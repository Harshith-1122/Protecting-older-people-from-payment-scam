"""Python Flask backend for SurakshaPay with MySQL persistence and session authentication."""

import json
import os
import random
import re
import urllib.request
from urllib.parse import urlencode
from datetime import datetime, timezone
from functools import wraps
from pathlib import Path

from flask import Flask, jsonify, redirect, request, send_from_directory, session
from flask_cors import CORS
import pymysql
from werkzeug.security import check_password_hash, generate_password_hash

from db import BASE_DIR, get_connection, init_db, load_env_file

load_env_file()

app = Flask(__name__, static_folder=None)
app.secret_key = os.environ.get("FLASK_SECRET_KEY", "surakshpay-workshop-2026-secret-key")
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
CORS(app, supports_credentials=True)

ALLOWED_STATIC_FILES = {
    "index.html",
    "styles.css",
    "translations.js",
    "app.js",
    "jsqr.js",
}

SCAM_KEYWORDS = [
    "kyc", "otp", "refund", "cashback", "prize", "lottery", "winner", "urgent",
    "blocked", "suspended", "verify", "reward", "pin", "claim", "police", "arrest",
    "customs", "parcel", "hospital", "emergency", "collect", "bit.ly", "tinyurl", "apk",
]

MULTILINGUAL_SCAM_TOKENS = [
    "केवाईसी", "ओटीपी", "बंद", "लिंक", "तुरंत",
    "முடக்க", "இணைப்பு", "உடனே",
    "ಸ್ಥಗಿತ", "ಲಿಂಕ್", "ತಕ್ಷಣ",
    "బ్లాక్", "లింక్", "వెంటనే",
]

URL_REGEX = re.compile(r"(?:https?://|www\.|bit\.ly/|tinyurl\.com/)[^\s]+", re.IGNORECASE)


def defang_link(url: str) -> str:
    defanged = re.sub(
        r"^https?",
        lambda m: "hxxps" if m.group(0).lower() == "https" else "hxxp",
        str(url),
        flags=re.IGNORECASE,
    )
    return defanged.replace(".", "[.]")


def extract_links(text: str):
    return list(dict.fromkeys(URL_REGEX.findall(text or "")))


def make_ticket_id() -> str:
    return f"CYB-2026-{random.randint(1000, 9999)}"


def login_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        user_id = session.get("user_id")
        if not user_id:
            return jsonify({"error": "Authentication required"}), 401
        return fn(user_id, *args, **kwargs)

    return wrapper


def build_user_bundle(cur, user_id: int):
    cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))
    user = cur.fetchone()
    if not user:
        return None

    cur.execute(
        "SELECT id, name, upi, default_amount AS defaultAmount, icon FROM trusted_payees WHERE user_id = %s ORDER BY id ASC",
        (user_id,),
    )
    trusted = cur.fetchall()

    cur.execute(
        """
        SELECT id, raw_target AS raw, defanged_target AS defanged, reason,
               DATE_FORMAT(created_at, '%%H:%%i') AS time
        FROM blocked_links
        WHERE user_id = %s
        ORDER BY id DESC LIMIT 30
        """,
        (user_id,),
    )
    blocked = cur.fetchall()

    cur.execute(
        """
        SELECT id, ticket_id AS ticket, target, reason,
               family_notified AS familyNotified, cyber_desk AS cyberDesk,
               DATE_FORMAT(created_at, '%%H:%%i') AS time
        FROM cyber_reports
        WHERE user_id = %s
        ORDER BY id DESC LIMIT 30
        """,
        (user_id,),
    )
    reports = cur.fetchall()

    cur.execute(
        """
        SELECT id, recipient, upi, amount, note, status,
               risk_level AS riskLevel, reasons_text AS reasonsText,
               DATE_FORMAT(created_at, '%%d %%b, %%H:%%i') AS time
        FROM transactions
        WHERE user_id = %s
        ORDER BY id DESC LIMIT 30
        """,
        (user_id,),
    )
    txns = cur.fetchall()

    return {
        "profile": {
            "id": user["id"],
            "elderName": user["elder_name"],
            "elderPhone": user["phone"],
            "lang": user["lang"],
            "bankName": user["bank_name"],
            "accLast4": user["acc_last4"],
            "upiId": user["upi_id"],
            "familyWord": user["family_word"],
            "familyName": user["family_name"],
            "familyRelation": user["family_relation"],
            "familyPhone": user["family_phone"],
            "cyberDept": user["cyber_dept"],
            "cyberContact": user["cyber_contact"],
        },
        "balance": user["balance"],
        "dailyCap": user["daily_cap"],
        "optInScamAlerts": bool(user["opt_in_alerts"]),
        "shareWeeklyReport": bool(user["share_weekly"]),
        "weeklySafeCount": user["weekly_safe_count"],
        "weeklyBlockedCount": user["weekly_blocked_count"],
        "trustedPayees": trusted,
        "blockedLinks": blocked,
        "cyberReports": reports,
        "transactions": txns,
    }


def dispatch_direct_notifications(user_row, ticket: str, defanged_target: str, reason: str):
    """Immediately format, log, and optionally webhook-dispatch alerts respecting user family consent."""
    allow_family = bool(user_row.get("opt_in_alerts", 1))
    family_msg = (
        f"URGENT FRAUD ALERT for {user_row['elder_name']} ({user_row['bank_name']} ****{user_row['acc_last4']}): "
        f"Blocked '{defanged_target}'. Reason: {reason}. Cyber Ticket: {ticket}."
    )
    cyber_msg = (
        f"CYBER FRAUD REPORT {ticket}: Victim {user_row['elder_name']} ({user_row['phone']}), "
        f"Linked {user_row['bank_name']} ****{user_row['acc_last4']} ({user_row['upi_id']}). "
        f"Suspect Target: {defanged_target}. Reason: {reason}."
    )

    payload = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "ticket": ticket,
        "family": {
            "name": user_row["family_name"],
            "to": user_row["family_phone"],
            "message": family_msg if allow_family else "",
            "status": "SENT_DIRECTLY" if allow_family else "SKIPPED_NO_CONSENT",
        },
        "cyber": {
            "dept": user_row["cyber_dept"],
            "to": user_row["cyber_contact"],
            "ticket": ticket,
            "message": cyber_msg,
            "status": "SENT_DIRECTLY",
        },
    }

    log_path = BASE_DIR / "cyber_dispatches.log"
    try:
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(payload, ensure_ascii=False) + "\n")
    except OSError:
        pass

    targets = [("CYBER_ALERT_WEBHOOK_URL", payload["cyber"])]
    if allow_family:
        targets.append(("FAMILY_ALERT_WEBHOOK_URL", payload["family"]))

    for env_key, sub_payload in targets:
        hook_url = os.environ.get(env_key, "").strip()
        if hook_url:
            try:
                req = urllib.request.Request(
                    hook_url,
                    data=json.dumps(sub_payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                urllib.request.urlopen(req, timeout=2)
            except Exception:
                pass

    return payload


def record_fraud_incident(cur, user_row, raw_target: str, reason: str, quarantine: bool = True):
    defanged = defang_link(raw_target)
    if quarantine:
        cur.execute(
            "SELECT id FROM blocked_links WHERE user_id = %s AND raw_target = %s LIMIT 1",
            (user_row["id"], raw_target),
        )
        if not cur.fetchone():
            cur.execute(
                "INSERT INTO blocked_links (user_id, raw_target, defanged_target, reason) VALUES (%s, %s, %s, %s)",
                (user_row["id"], raw_target, defanged, reason[:255]),
            )

    ticket = make_ticket_id()
    allow_family = bool(user_row.get("opt_in_alerts", 1))
    family_notified = (
        f"{user_row['family_name']} ({user_row['family_phone']})"
        if allow_family
        else "Kept private (no family consent)"
    )
    cyber_desk = f"{user_row['cyber_dept']} ({user_row['cyber_contact']})"
    cur.execute(
        """
        INSERT INTO cyber_reports (user_id, ticket_id, target, reason, family_notified, cyber_desk)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (user_row["id"], ticket, defanged, reason[:255], family_notified, cyber_desk),
    )
    dispatched = dispatch_direct_notifications(user_row, ticket, defanged, reason)
    return ticket, defanged, dispatched


# Static frontend routes & deep-link fraud redirectors
@app.get("/")
def serve_index():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/check")
def redirect_to_inspector():
    params = {}
    for key in ("inspect", "link", "sms", "msg", "qr"):
        val = (request.args.get(key) or "").strip()
        if val:
            norm_key = "sms" if key == "msg" else ("inspect" if key == "link" else key)
            params[norm_key] = val
    target = "/?" + urlencode(params) if params else "/"
    return redirect(target, code=302)


@app.get("/demo-fraud-link")
def demo_fraud_redirect():
    params = urlencode({
        "inspect": "http://bit.ly/sbi-kyc-update",
        "sms": "URGENT: Your SBI KYC is blocked! Click http://bit.ly/sbi-kyc-update and pay ₹10 or share OTP immediately."
    })
    return redirect(f"/?{params}", code=302)


@app.get("/demo-safe-link")
def demo_safe_redirect():
    params = urlencode({
        "sms": "Hi Amma, your monthly milk bill for June is ₹950. Please pay whenever convenient. - Ramesh Dairy"
    })
    return redirect(f"/?{params}", code=302)


@app.get("/api/public/inspect")
def public_inspect():
    text = (request.args.get("text") or "").strip()
    if not text:
        return jsonify({"isScam": False, "hits": [], "defangedLink": None})
    lower = text.lower()
    hits = [kw.upper() for kw in SCAM_KEYWORDS if kw in lower]
    hits.extend([tok for tok in MULTILINGUAL_SCAM_TOKENS if tok in text])
    links = extract_links(text)
    is_scam = bool(hits or links)
    defanged = defang_link(links[0]) if links else None
    return jsonify({"isScam": is_scam, "hits": hits[:4], "defangedLink": defanged})


@app.get("/<path:filename>")
def serve_static(filename: str):
    if filename in ALLOWED_STATIC_FILES:
        return send_from_directory(BASE_DIR, filename)
    return jsonify({"error": "Not found"}), 404


@app.after_request
def add_no_cache_headers(response):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    return response


@app.errorhandler(pymysql.MySQLError)
def handle_mysql_error(exc):
    return jsonify({"error": f"MySQL error ({exc.args[0]}): check MYSQL_USER / MYSQL_PASSWORD in .env"}), 500


@app.get("/api/health")
def health_check():
    try:
        conn = get_connection()
        conn.close()
        return jsonify({"ok": True, "database": "mysql"})
    except Exception as exc:
        return jsonify({"ok": False, "error": str(exc)}), 500


# Authentication routes
@app.post("/api/auth/register")
def register():
    data = request.get_json(silent=True) or {}
    phone = (data.get("elderPhone") or "").strip()
    password = (data.get("password") or "").strip()
    elder_name = (data.get("elderName") or "").strip()
    if not phone or not password or not elder_name:
        return jsonify({"error": "Name, mobile number, and PIN/password are required."}), 400
    if len(password) < 4:
        return jsonify({"error": "Password/PIN must be at least 4 characters."}), 400

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id FROM users WHERE phone = %s", (phone,))
            if cur.fetchone():
                return jsonify({"error": "An account with this mobile number already exists. Please login."}), 409

            pw_hash = generate_password_hash(password)
            cur.execute(
                """
                INSERT INTO users (
                    elder_name, phone, password_hash, lang, bank_name, acc_last4, upi_id,
                    family_word, family_name, family_relation, family_phone, cyber_dept, cyber_contact, opt_in_alerts
                ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    elder_name,
                    phone,
                    pw_hash,
                    (data.get("lang") or "en")[:10],
                    (data.get("bankName") or "State Bank of India").strip(),
                    (data.get("accLast4") or "4821").strip()[:4],
                    (data.get("upiId") or "user@sbi").strip(),
                    (data.get("familyWord") or "Mango Tree").strip(),
                    (data.get("familyName") or "Aarav").strip(),
                    (data.get("familyRelation") or "Grandson").strip(),
                    (data.get("familyPhone") or "+91 98765 43210").strip(),
                    (data.get("cyberDept") or "National Cyber Crime Cell (1930)").strip(),
                    (data.get("cyberContact") or "1930 / cybercell@sbi.co.in").strip(),
                    int(bool(data.get("optInScamAlerts", True))),
                ),
            )
            user_id = cur.lastrowid

            # Seed default trusted payees including family helper
            family_label = f"{(data.get('familyName') or 'Aarav').strip()} ({(data.get('familyRelation') or 'Grandson').strip()})"
            defaults = [
                ("Ramesh (Milkman)", "ramesh.dairy@upi", 350, "🥛"),
                ("Apollo Pharmacy", "apollomed@upi", 620, "💊"),
                (family_label, "family.home@upi", 1000, "👦"),
            ]
            cur.executemany(
                "INSERT INTO trusted_payees (user_id, name, upi, default_amount, icon) VALUES (%s, %s, %s, %s, %s)",
                [(user_id, n, u, a, i) for (n, u, a, i) in defaults],
            )
            conn.commit()

            # Redirect user to Login page after registration (do not auto-login)
            return jsonify({"ok": True, "message": "Account created successfully", "phone": phone}), 201
    finally:
        conn.close()


@app.post("/api/auth/login")
def login():
    data = request.get_json(silent=True) or {}
    phone = (data.get("phone") or "").strip()
    password = (data.get("password") or "").strip()
    if not phone or not password:
        return jsonify({"error": "Mobile number and PIN/password are required."}), 400

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT id, password_hash FROM users WHERE phone = %s", (phone,))
            user = cur.fetchone()
            if not user or not check_password_hash(user["password_hash"], password):
                return jsonify({"error": "Invalid mobile number or PIN/password."}), 401

            session["user_id"] = user["id"]
            bundle = build_user_bundle(cur, user["id"])
            return jsonify(bundle)
    finally:
        conn.close()


@app.post("/api/auth/logout")
def logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/auth/me")
@login_required
def get_me(user_id: int):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            bundle = build_user_bundle(cur, user_id)
            if not bundle:
                session.clear()
                return jsonify({"error": "Session expired"}), 401
            return jsonify(bundle)
    finally:
        conn.close()


@app.put("/api/profile")
@login_required
def update_profile(user_id: int):
    data = request.get_json(silent=True) or {}
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE users SET
                    elder_name = COALESCE(%s, elder_name),
                    lang = COALESCE(%s, lang),
                    bank_name = COALESCE(%s, bank_name),
                    acc_last4 = COALESCE(%s, acc_last4),
                    upi_id = COALESCE(%s, upi_id),
                    family_word = COALESCE(%s, family_word),
                    family_name = COALESCE(%s, family_name),
                    family_relation = COALESCE(%s, family_relation),
                    family_phone = COALESCE(%s, family_phone),
                    cyber_dept = COALESCE(%s, cyber_dept),
                    cyber_contact = COALESCE(%s, cyber_contact),
                    daily_cap = COALESCE(%s, daily_cap),
                    opt_in_alerts = COALESCE(%s, opt_in_alerts),
                    share_weekly = COALESCE(%s, share_weekly)
                WHERE id = %s
                """,
                (
                    data.get("elderName"),
                    data.get("lang"),
                    data.get("bankName"),
                    data.get("accLast4"),
                    data.get("upiId"),
                    data.get("familyWord"),
                    data.get("familyName"),
                    data.get("familyRelation"),
                    data.get("familyPhone"),
                    data.get("cyberDept"),
                    data.get("cyberContact"),
                    data.get("dailyCap"),
                    int(data["optInScamAlerts"]) if "optInScamAlerts" in data else None,
                    int(data["shareWeeklyReport"]) if "shareWeeklyReport" in data else None,
                    user_id,
                ),
            )
            conn.commit()
            return jsonify(build_user_bundle(cur, user_id))
    finally:
        conn.close()


@app.post("/api/trusted")
@login_required
def add_trusted(user_id: int):
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Name is required"}), 400
    upi = (data.get("upi") or (re.sub(r"\s+", ".", name.lower()) + "@upi")).strip()
    amount = int(data.get("defaultAmount") or 500)
    icon = data.get("icon") or "⭐"

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO trusted_payees (user_id, name, upi, default_amount, icon) VALUES (%s, %s, %s, %s, %s)",
                (user_id, name, upi, amount, icon),
            )
            conn.commit()
            return jsonify(build_user_bundle(cur, user_id)), 201
    finally:
        conn.close()


@app.delete("/api/trusted/<int:payee_id>")
@login_required
def remove_trusted(user_id: int, payee_id: int):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM trusted_payees WHERE id = %s AND user_id = %s", (payee_id, user_id))
            conn.commit()
            return jsonify(build_user_bundle(cur, user_id))
    finally:
        conn.close()


@app.post("/api/payments")
@login_required
def record_payment(user_id: int):
    data = request.get_json(silent=True) or {}
    recipient = (data.get("recipient") or "").strip()
    upi = (data.get("upi") or recipient).strip()
    amount = int(data.get("amount") or 0)
    note = (data.get("note") or "").strip()
    status = data.get("status")
    risk_level = data.get("riskLevel") or "safe"
    reasons = data.get("reasons") or []
    add_after = bool(data.get("addAfter"))
    upi_pin = (data.get("upiPin") or "").strip()

    if not recipient or amount <= 0 or status not in ("completed", "blocked"):
        return jsonify({"error": "Invalid payment payload"}), 400

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))
            user = cur.fetchone()
            if not user:
                return jsonify({"error": "User not found"}), 404

            if status == "completed":
                if not upi_pin or not check_password_hash(user["password_hash"], upi_pin):
                    return jsonify({"error": "Invalid Secret UPI PIN. Payment not authorized."}), 401
                if amount > user["balance"]:
                    return jsonify({"error": "Insufficient bank balance."}), 400

            cur.execute(
                """
                INSERT INTO transactions (user_id, recipient, upi, amount, note, status, risk_level, reasons_text)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (user_id, recipient, upi, amount, note, status, risk_level, "; ".join(reasons)),
            )

            ticket = None
            dispatched = None
            if status == "completed":
                new_balance = max(0, user["balance"] - amount)
                cur.execute(
                    "UPDATE users SET balance = %s, weekly_safe_count = weekly_safe_count + 1 WHERE id = %s",
                    (new_balance, user_id),
                )
                if add_after:
                    cur.execute(
                        "SELECT id FROM trusted_payees WHERE user_id = %s AND LOWER(name) = LOWER(%s)",
                        (user_id, recipient),
                    )
                    if not cur.fetchone():
                        cur.execute(
                            "INSERT INTO trusted_payees (user_id, name, upi, default_amount, icon) VALUES (%s, %s, %s, %s, '⭐')",
                            (user_id, recipient, upi, amount),
                        )
            else:
                cur.execute(
                    "UPDATE users SET weekly_blocked_count = weekly_blocked_count + 1 WHERE id = %s",
                    (user_id,),
                )
                ticket, _, dispatched = record_fraud_incident(
                    cur, user, upi or recipient, "; ".join(reasons) or "Blocked risky payment"
                )

            conn.commit()
            bundle = build_user_bundle(cur, user_id)
            bundle["ticket"] = ticket
            bundle["dispatchedAlerts"] = dispatched
            return jsonify(bundle)
    finally:
        conn.close()


@app.post("/api/messages/check")
@login_required
def check_message(user_id: int):
    data = request.get_json(silent=True) or {}
    text = (data.get("text") or "").strip()
    if not text:
        return jsonify({"error": "Message text is required"}), 400

    lower = text.lower()
    hits = [kw.upper() for kw in SCAM_KEYWORDS if kw in lower]
    hits.extend([tok for tok in MULTILINGUAL_SCAM_TOKENS if tok in text])
    links = extract_links(text)

    is_scam = bool(hits or links)
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            ticket = None
            defanged = None
            dispatched = None
            if is_scam:
                cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))
                user = cur.fetchone()
                reason_str = ", ".join(hits[:4]) if hits else "SUSPICIOUS LINK"
                target = links[0] if links else text[:60]
                ticket, defanged, dispatched = record_fraud_incident(
                    cur, user, target, reason_str, quarantine=bool(links)
                )
                cur.execute(
                    "UPDATE users SET weekly_blocked_count = weekly_blocked_count + 1 WHERE id = %s",
                    (user_id,),
                )
                amt_match = re.search(r"(?:₹|rs\.?\s*)([0-9,]+)", text, re.IGNORECASE)
                est_amt = int(amt_match.group(1).replace(",", "")) if amt_match else 0
                cur.execute(
                    """
                    INSERT INTO transactions (user_id, recipient, upi, amount, note, status, risk_level, reasons_text)
                    VALUES (%s, %s, %s, %s, %s, 'blocked', 'high', %s)
                    """,
                    (user_id, "Scam SMS / Link", defanged or target[:120], est_amt, text[:120], reason_str),
                )
                conn.commit()

            bundle = build_user_bundle(cur, user_id)
            return jsonify(
                {
                    "isScam": is_scam,
                    "hits": hits[:4],
                    "links": links,
                    "defangedLink": defanged,
                    "ticket": ticket,
                    "dispatchedAlerts": dispatched,
                    "bundle": bundle,
                }
            )
    finally:
        conn.close()


@app.post("/api/scan")
@login_required
def verify_scan(user_id: int):
    data = request.get_json(silent=True) or {}
    qr_text = (data.get("qrText") or "").strip()
    if not qr_text:
        return jsonify({"error": "QR content is required"}), 400

    lower = qr_text.lower()
    hits = [kw for kw in SCAM_KEYWORDS if kw in lower]
    is_scam = bool(hits or "http://" in lower or "https://" in lower)

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            ticket = None
            defanged = None
            dispatched = None
            if is_scam:
                cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))
                user = cur.fetchone()
                reason_str = f"Fake QR ({', '.join(hits[:4]) or 'scam link'})"
                ticket, defanged, dispatched = record_fraud_incident(
                    cur, user, qr_text, reason_str, quarantine=True
                )
                cur.execute(
                    "UPDATE users SET weekly_blocked_count = weekly_blocked_count + 1 WHERE id = %s",
                    (user_id,),
                )
                amt_match = re.search(r"(?:am=|₹|rs\.?\s*)([0-9,]+)", qr_text, re.IGNORECASE)
                est_amt = int(amt_match.group(1).replace(",", "")) if amt_match else 0
                cur.execute(
                    """
                    INSERT INTO transactions (user_id, recipient, upi, amount, note, status, risk_level, reasons_text)
                    VALUES (%s, %s, %s, %s, %s, 'blocked', 'high', %s)
                    """,
                    (user_id, "Fake QR Scan", defanged or qr_text[:120], est_amt, "QR Scanner Block", reason_str),
                )
                conn.commit()

            bundle = build_user_bundle(cur, user_id)
            return jsonify(
                {
                    "isScam": is_scam,
                    "hits": hits[:4],
                    "defangedLink": defanged,
                    "ticket": ticket,
                    "dispatchedAlerts": dispatched,
                    "bundle": bundle,
                }
            )
    finally:
        conn.close()


@app.get("/api/transactions")
@login_required
def list_transactions(user_id: int):
    conn = get_connection()
    try:
        with conn.cursor() as cur:
            return jsonify(build_user_bundle(cur, user_id))
    finally:
        conn.close()


@app.post("/api/cyber-reports")
@login_required
def create_cyber_report(user_id: int):
    data = request.get_json(silent=True) or {}
    target = (data.get("target") or "Suspicious sender").strip()
    reason = (data.get("reason") or "Manual user report").strip()
    quarantine = bool(data.get("quarantine", True))

    conn = get_connection()
    try:
        with conn.cursor() as cur:
            cur.execute("SELECT * FROM users WHERE id = %s", (user_id,))
            user = cur.fetchone()
            ticket, defanged, dispatched = record_fraud_incident(cur, user, target, reason, quarantine=quarantine)
            conn.commit()
            bundle = build_user_bundle(cur, user_id)
            bundle["ticket"] = ticket
            bundle["defangedTarget"] = defanged
            bundle["dispatchedAlerts"] = dispatched
            return jsonify(bundle), 201
    finally:
        conn.close()


if __name__ == "__main__":
    try:
        init_db()
    except Exception as exc:
        print(f"[WARN] Could not auto-init MySQL on startup: {exc}")
        print("[WARN] Verify MYSQL_HOST/MYSQL_USER/MYSQL_PASSWORD in .env and ensure MySQL is running.")
    port = int(os.environ.get("PORT", "8765"))
    app.run(host="127.0.0.1", port=port, debug=False)

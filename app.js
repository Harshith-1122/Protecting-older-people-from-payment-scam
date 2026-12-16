// SurakshaPay Frontend Controller
// Flask + MySQL Auth (Login/Register/Logout) + Auto-Narration + jsQR Camera/Image Scanner + Safety Engine

(function () {
  const DEFAULT_PROFILE = {
    elderName: "Lakshmi Amma",
    elderPhone: "+91 98450 11223",
    lang: "en",
    bankName: "State Bank of India",
    accLast4: "4821",
    upiId: "lakshmi@sbi",
    familyWord: "Mango Tree",
    familyName: "Aarav",
    familyRelation: "Grandson",
    familyPhone: "+91 98765 43210",
    cyberDept: "National Cyber Crime Cell (1930)",
    cyberContact: "1930 / cybercell@sbi.co.in"
  };

  const state = {
    authenticated: false,
    editingProfile: false,
    profile: { ...DEFAULT_PROFILE },
    lang: "en",
    screen: "setup",
    callActive: false,
    balance: 24500,
    trustedPayees: window.DEFAULT_TRUSTED_PAYEES.map((p) => ({ ...p })),
    dailyCap: 2000,
    familyWord: "Mango Tree",
    weeklySafeCount: 6,
    weeklyBlockedCount: 1,
    shareWeeklyReport: false,
    optInScamAlerts: true,
    simResults: { 1: null, 2: null, 3: null },
    simScore: 0,
    pendingPayment: null,
    familyWordVerified: false,
    calmPauseRemaining: 0,
    blockedLinks: [],
    cyberReports: [],
    transactions: [],
    balanceVisible: false,
    contactSearchQuery: "",
    lastDetectedThreat: null,
    cameraStream: null,
    scanLoopTimer: null
  };

  let captionTimeout = null;
  let calmPauseInterval = null;
  let lastSpokenAt = 0;

  function t(key, vars = {}) {
    const dict = window.TRANSLATIONS[state.lang] || window.TRANSLATIONS.en;
    let text = dict[key] || window.TRANSLATIONS.en[key] || key;
    Object.keys(vars).forEach((k) => {
      text = text.replace(new RegExp(`\\{${k}\\}`, "g"), String(vars[k]));
    });
    return text;
  }

  function speak(text, { force = true } = {}) {
    if (!text) return;
    const now = Date.now();
    if (!force && now - lastSpokenAt < 350) return;
    lastSpokenAt = now;

    const captionBar = document.getElementById("voiceCaptionBar");
    const captionText = document.getElementById("voiceCaptionText");
    captionText.textContent = text;
    captionBar.classList.remove("hidden");

    const ashaBubble = document.getElementById("ashaSpeechBubble");
    if (ashaBubble) ashaBubble.textContent = text;

    if (captionTimeout) clearTimeout(captionTimeout);
    captionTimeout = setTimeout(() => {
      captionBar.classList.add("hidden");
    }, 8500);

    if ("speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
        const utterance = new SpeechSynthesisUtterance(text);
        const langObj = window.SURAKSHA_LANGS.find((l) => l.code === state.lang);
        utterance.lang = langObj ? langObj.ttsLang : "en-IN";
        utterance.rate = 0.94;
        utterance.pitch = 1.04;
        if (typeof window.speechSynthesis.getVoices === "function") {
          const voices = window.speechSynthesis.getVoices() || [];
          const preferred = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(state.lang));
          if (preferred) utterance.voice = preferred;
        }
        window.speechSynthesis.speak(utterance);
      } catch (_err) {
        // Visual caption stays visible
      }
    }
  }

  let useStaticFallback = false;

  function getLocalDb() {
    const empty = { users: {}, sessionPhone: null };
    try {
      const raw = window.localStorage && window.localStorage.getItem("surakshpay_static_db");
      return raw ? { ...empty, ...JSON.parse(raw) } : empty;
    } catch (_err) {
      return empty;
    }
  }

  function saveLocalDb(dbObj) {
    try {
      if (window.localStorage) {
        window.localStorage.setItem("surakshpay_static_db", JSON.stringify(dbObj));
      }
    } catch (_err) {
      // Ignore storage quota errors
    }
  }

  function makeLocalError(msg, status) {
    const err = new Error(msg);
    err.status = status;
    return err;
  }

  function recordLocalIncident(user, rawTarget, reason, quarantine = true) {
    const defanged = defangLink(rawTarget);
    const nowTime = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (quarantine && !user.blockedLinks.some((b) => b.raw === rawTarget)) {
      user.blockedLinks.unshift({ raw: rawTarget, defanged, reason, time: nowTime });
    }
    const ticket = "CYB-2026-" + String(Math.floor(1000 + Math.random() * 9000));
    const allowFamily = Boolean(user.optInScamAlerts);
    user.cyberReports.unshift({
      ticket,
      target: defanged,
      reason,
      familyNotified: allowFamily
        ? `${user.profile.familyName} (${user.profile.familyPhone})`
        : "Kept private (no family consent)",
      cyberDesk: `${user.profile.cyberDept} (${user.profile.cyberContact})`,
      time: nowTime
    });
    const dispatchedAlerts = {
      ticket,
      family: {
        name: user.profile.familyName,
        to: user.profile.familyPhone,
        message: allowFamily
          ? `URGENT FRAUD ALERT for ${user.profile.elderName} (${user.profile.bankName} ****${user.profile.accLast4}): Blocked "${defanged}". Reason: ${reason}. Cyber Ticket: ${ticket}.`
          : "",
        status: allowFamily ? "SENT_DIRECTLY" : "SKIPPED_NO_CONSENT"
      },
      cyber: {
        dept: user.profile.cyberDept,
        to: user.profile.cyberContact,
        ticket,
        message: `CYBER FRAUD REPORT ${ticket}: Victim ${user.profile.elderName}, Suspect Target: ${defanged}. Reason: ${reason}.`,
        status: "SENT_DIRECTLY"
      }
    };
    return { ticket, defanged, dispatchedAlerts };
  }

  function buildLocalBundle(user) {
    return {
      profile: { ...user.profile },
      balance: user.balance,
      dailyCap: user.dailyCap,
      optInScamAlerts: user.optInScamAlerts,
      shareWeeklyReport: user.shareWeeklyReport,
      weeklySafeCount: user.weeklySafeCount,
      weeklyBlockedCount: user.weeklyBlockedCount,
      trustedPayees: user.trustedPayees.slice(),
      blockedLinks: user.blockedLinks.slice(0, 30),
      cyberReports: user.cyberReports.slice(0, 30),
      transactions: user.transactions.slice(0, 30)
    };
  }

  async function localApiFetch(url, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : {};
    const db = getLocalDb();
    const pathOnly = url.split("?")[0];

    if (pathOnly === "/api/public/inspect") {
      const qs = new URLSearchParams(url.split("?")[1] || "");
      const text = (qs.get("text") || "").trim();
      const lower = text.toLowerCase();
      const hits = window.SCAM_KEYWORDS.filter((kw) => lower.includes(kw)).map((k) => k.toUpperCase());
      const links = extractLinks(text);
      return {
        isScam: Boolean(hits.length || links.length),
        hits: hits.slice(0, 4),
        defangedLink: links[0] ? defangLink(links[0]) : null
      };
    }

    if (pathOnly === "/api/auth/register" && method === "POST") {
      const phone = (body.elderPhone || "").trim();
      const password = (body.password || "").trim();
      const elderName = (body.elderName || "").trim();
      if (!phone || !password || !elderName) throw makeLocalError("Name, mobile number, and PIN are required.", 400);
      if (password.length < 4) throw makeLocalError("PIN/Password must be at least 4 characters.", 400);
      if (db.users[phone]) throw makeLocalError("Account already exists. Please login.", 409);

      const famName = (body.familyName || "Aarav").trim();
      const famRel = (body.familyRelation || "Grandson").trim();
      db.users[phone] = {
        password,
        profile: {
          elderName,
          elderPhone: phone,
          lang: body.lang || "en",
          bankName: body.bankName || "State Bank of India",
          accLast4: (body.accLast4 || "4821").slice(0, 4),
          upiId: body.upiId || "user@sbi",
          familyWord: body.familyWord || "Mango Tree",
          familyName: famName,
          familyRelation: famRel,
          familyPhone: body.familyPhone || "+91 98765 43210",
          cyberDept: body.cyberDept || "National Cyber Crime Cell (1930)",
          cyberContact: body.cyberContact || "1930 / cybercell@sbi.co.in"
        },
        balance: 24500,
        dailyCap: 2000,
        optInScamAlerts: body.optInScamAlerts !== false,
        shareWeeklyReport: false,
        weeklySafeCount: 6,
        weeklyBlockedCount: 1,
        trustedPayees: [
          { id: 1, name: "Ramesh (Milkman)", upi: "ramesh.dairy@upi", defaultAmount: 350, icon: "🥛" },
          { id: 2, name: "Apollo Pharmacy", upi: "apollomed@upi", defaultAmount: 620, icon: "💊" },
          { id: 3, name: `${famName} (${famRel})`, upi: "family.home@upi", defaultAmount: 1000, icon: "👦" }
        ],
        blockedLinks: [],
        cyberReports: [],
        transactions: []
      };
      saveLocalDb(db);
      return { ok: true, message: "Account created successfully", phone };
    }

    if (pathOnly === "/api/auth/login" && method === "POST") {
      const phone = (body.phone || "").trim();
      const password = (body.password || "").trim();
      const user = db.users[phone];
      if (!user || user.password !== password) throw makeLocalError("Invalid mobile number or PIN/password.", 401);
      db.sessionPhone = phone;
      saveLocalDb(db);
      return buildLocalBundle(user);
    }

    if (pathOnly === "/api/auth/logout" && method === "POST") {
      db.sessionPhone = null;
      saveLocalDb(db);
      return { ok: true };
    }

    const currentUser = db.sessionPhone ? db.users[db.sessionPhone] : null;
    if (!currentUser) throw makeLocalError("Authentication required", 401);

    if (pathOnly === "/api/auth/me" || pathOnly === "/api/transactions") {
      return buildLocalBundle(currentUser);
    }

    if (pathOnly === "/api/profile" && method === "PUT") {
      Object.keys(body).forEach((k) => {
        if (k in currentUser.profile) currentUser.profile[k] = body[k];
      });
      if ("dailyCap" in body) currentUser.dailyCap = Number(body.dailyCap);
      if ("optInScamAlerts" in body) currentUser.optInScamAlerts = Boolean(body.optInScamAlerts);
      if ("shareWeeklyReport" in body) currentUser.shareWeeklyReport = Boolean(body.shareWeeklyReport);
      saveLocalDb(db);
      return buildLocalBundle(currentUser);
    }

    if (pathOnly === "/api/trusted" && method === "POST") {
      const name = (body.name || "").trim();
      if (!name) throw makeLocalError("Name is required", 400);
      currentUser.trustedPayees.push({
        id: Date.now(),
        name,
        upi: name.toLowerCase().replace(/\s+/g, ".") + "@upi",
        defaultAmount: 500,
        icon: "⭐"
      });
      saveLocalDb(db);
      return buildLocalBundle(currentUser);
    }

    if (pathOnly.startsWith("/api/trusted/") && method === "DELETE") {
      const idNum = Number(pathOnly.split("/").pop());
      currentUser.trustedPayees = currentUser.trustedPayees.filter((p) => Number(p.id) !== idNum);
      saveLocalDb(db);
      return buildLocalBundle(currentUser);
    }

    if (pathOnly === "/api/payments" && method === "POST") {
      const amount = Number(body.amount || 0);
      if (body.status === "completed") {
        if (!body.upiPin || body.upiPin !== currentUser.password) {
          throw makeLocalError("Invalid Secret UPI PIN. Payment not authorized.", 401);
        }
        if (amount > currentUser.balance) throw makeLocalError("Insufficient bank balance.", 400);
        currentUser.balance -= amount;
        currentUser.weeklySafeCount += 1;
        if (body.addAfter && !currentUser.trustedPayees.some((x) => x.name.toLowerCase() === body.recipient.toLowerCase())) {
          currentUser.trustedPayees.push({ id: Date.now(), name: body.recipient, upi: body.upi, defaultAmount: amount, icon: "⭐" });
        }
      } else {
        currentUser.weeklyBlockedCount += 1;
      }

      const timeStr = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      currentUser.transactions.unshift({
        id: Date.now(),
        recipient: body.recipient,
        upi: body.upi,
        amount,
        note: body.note || "",
        status: body.status,
        riskLevel: body.riskLevel || "safe",
        reasonsText: (body.reasons || []).join("; "),
        time: timeStr
      });

      let ticket = null;
      let dispatchedAlerts = null;
      if (body.status === "blocked") {
        const inc = recordLocalIncident(
          currentUser,
          body.upi || body.recipient,
          (body.reasons || []).join("; ") || "Blocked risky payment"
        );
        ticket = inc.ticket;
        dispatchedAlerts = inc.dispatchedAlerts;
      }
      saveLocalDb(db);
      const bundle = buildLocalBundle(currentUser);
      bundle.ticket = ticket;
      bundle.dispatchedAlerts = dispatchedAlerts;
      return bundle;
    }

    if (pathOnly === "/api/messages/check" && method === "POST") {
      const text = (body.text || "").trim();
      const lower = text.toLowerCase();
      const hits = window.SCAM_KEYWORDS.filter((kw) => lower.includes(kw)).map((k) => k.toUpperCase());
      const links = extractLinks(text);
      const isScam = Boolean(hits.length || links.length);
      let inc = { ticket: null, defanged: null, dispatchedAlerts: null };
      if (isScam) {
        const reasonStr = hits.length ? hits.slice(0, 4).join(", ") : "SUSPICIOUS LINK";
        inc = recordLocalIncident(currentUser, links[0] || text.slice(0, 60), reasonStr, Boolean(links.length));
        currentUser.weeklyBlockedCount += 1;
        currentUser.transactions.unshift({
          id: Date.now(),
          recipient: "Scam SMS / Link",
          upi: inc.defanged || text.slice(0, 40),
          amount: 0,
          note: text.slice(0, 100),
          status: "blocked",
          riskLevel: "high",
          reasonsText: reasonStr,
          time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        });
        saveLocalDb(db);
      }
      return {
        isScam,
        hits: hits.slice(0, 4),
        links,
        defangedLink: inc.defanged,
        ticket: inc.ticket,
        dispatchedAlerts: inc.dispatchedAlerts,
        bundle: buildLocalBundle(currentUser)
      };
    }

    if (pathOnly === "/api/scan" && method === "POST") {
      const qrText = (body.qrText || "").trim();
      const lower = qrText.toLowerCase();
      const hits = window.SCAM_KEYWORDS.filter((kw) => lower.includes(kw));
      const isScam = Boolean(hits.length || lower.includes("http://") || lower.includes("https://"));
      let inc = { ticket: null, defanged: null, dispatchedAlerts: null };
      if (isScam) {
        const reasonStr = `Fake QR (${hits.slice(0, 4).join(", ") || "scam link"})`;
        inc = recordLocalIncident(currentUser, qrText, reasonStr, true);
        currentUser.weeklyBlockedCount += 1;
        currentUser.transactions.unshift({
          id: Date.now(),
          recipient: "Fake QR Scan",
          upi: inc.defanged || qrText.slice(0, 40),
          amount: 5000,
          note: "QR Scanner Block",
          status: "blocked",
          riskLevel: "high",
          reasonsText: reasonStr,
          time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        });
        saveLocalDb(db);
      }
      return {
        isScam,
        hits: hits.slice(0, 4),
        defangedLink: inc.defanged,
        ticket: inc.ticket,
        dispatchedAlerts: inc.dispatchedAlerts,
        bundle: buildLocalBundle(currentUser)
      };
    }

    if (pathOnly === "/api/cyber-reports" && method === "POST") {
      const inc = recordLocalIncident(currentUser, body.target || "Suspicious sender", body.reason || "Manual report", true);
      saveLocalDb(db);
      const bundle = buildLocalBundle(currentUser);
      bundle.ticket = inc.ticket;
      bundle.defangedTarget = inc.defanged;
      bundle.dispatchedAlerts = inc.dispatchedAlerts;
      return bundle;
    }

    throw makeLocalError("Endpoint unavailable in static mode", 404);
  }

  async function apiFetch(url, options = {}) {
    if (useStaticFallback) {
      return localApiFetch(url, options);
    }
    const res = await fetch(url, {
      credentials: "include",
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function applyBundle(bundle) {
    if (!bundle || !bundle.profile) return;
    state.authenticated = true;
    state.profile = { ...DEFAULT_PROFILE, ...bundle.profile };
    state.lang = state.profile.lang || "en";
    state.familyWord = state.profile.familyWord || "Mango Tree";
    state.balance = bundle.balance ?? state.balance;
    state.dailyCap = bundle.dailyCap ?? state.dailyCap;
    state.optInScamAlerts = bundle.optInScamAlerts ?? true;
    state.shareWeeklyReport = bundle.shareWeeklyReport ?? false;
    state.weeklySafeCount = bundle.weeklySafeCount ?? 6;
    state.weeklyBlockedCount = bundle.weeklyBlockedCount ?? 1;
    state.trustedPayees = Array.isArray(bundle.trustedPayees) ? bundle.trustedPayees : [];
    state.blockedLinks = Array.isArray(bundle.blockedLinks) ? bundle.blockedLinks : [];
    state.cyberReports = Array.isArray(bundle.cyberReports) ? bundle.cyberReports : [];
    state.transactions = Array.isArray(bundle.transactions) ? bundle.transactions : [];
  }

  function showAuthError(msg) {
    const box = document.getElementById("authErrorBox");
    if (!msg) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    showAuthSuccess("");
    box.textContent = msg;
    box.classList.remove("hidden");
    speak(msg);
  }

  function showAuthSuccess(msg) {
    const box = document.getElementById("authSuccessBox");
    if (!msg) {
      box.classList.add("hidden");
      box.textContent = "";
      return;
    }
    box.textContent = msg;
    box.classList.remove("hidden");
  }

  function setAuthMode(mode, { keepSuccess = false } = {}) {
    const isLogin = mode === "login";
    document.getElementById("tabLoginBtn").classList.toggle("active", isLogin);
    document.getElementById("tabRegisterBtn").classList.toggle("active", !isLogin);
    document.getElementById("loginForm").classList.toggle("hidden", !isLogin);
    document.getElementById("registerWrapper").classList.toggle("hidden", isLogin);
    showAuthError("");
    if (!keepSuccess) showAuthSuccess("");
  }

  function syncProfileIntoFormAndUI() {
    const p = state.profile;
    document.getElementById("setupElderName").value = p.elderName;
    document.getElementById("setupElderPhone").value = p.elderPhone;
    document.getElementById("setupLangSelect").value = state.lang;
    document.getElementById("setupBankName").value = p.bankName;
    document.getElementById("setupAccLast4").value = p.accLast4;
    document.getElementById("setupUpiId").value = p.upiId;
    document.getElementById("setupFamilyWord").value = state.familyWord;
    document.getElementById("setupFamilyName").value = p.familyName;
    document.getElementById("setupFamilyRelation").value = p.familyRelation;
    document.getElementById("setupFamilyPhone").value = p.familyPhone;
    document.getElementById("setupCyberDept").value = p.cyberDept;
    document.getElementById("setupCyberContact").value = p.cyberContact;

    document.getElementById("homeGreeting").textContent = `Namaste, ${p.elderName}`;
    document.getElementById("linkedAccountBadge").textContent = t("linkedAccountBadge", {
      bank: p.bankName,
      last4: p.accLast4
    });
    document.getElementById("homeFamilySub").textContent = `${p.familyName} (${p.familyRelation}) • ${p.familyPhone}`;
    document.getElementById("optInAlertToggle").checked = state.optInScamAlerts;
    document.getElementById("setupFamilyConsentCheck").checked = state.optInScamAlerts;
    document.getElementById("weeklyShareToggle").checked = state.shareWeeklyReport;

    // Show/hide password field depending on whether editing existing logged-in profile
    const pwGroup = document.getElementById("setupPasswordGroup");
    const pwInput = document.getElementById("setupPassword");
    pwGroup.classList.toggle("hidden", state.editingProfile);
    pwInput.required = !state.editingProfile;
    document.getElementById("authModeTabs").classList.toggle("hidden", state.editingProfile);
    document.getElementById("logoutBtn").classList.toggle("hidden", !state.authenticated);
  }

  function renderLanguageSelectors() {
    const container = document.getElementById("langSwitcher");
    container.innerHTML = "";
    const setupSelect = document.getElementById("setupLangSelect");
    setupSelect.innerHTML = "";

    window.SURAKSHA_LANGS.forEach((lang) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lang-pill" + (state.lang === lang.code ? " active" : "");
      btn.textContent = `${lang.native} (${lang.label})`;
      btn.addEventListener("click", () => {
        state.lang = lang.code;
        state.profile.lang = lang.code;
        applyTranslations();
        if (state.authenticated) {
          apiFetch("/api/profile", { method: "PUT", body: JSON.stringify({ lang: state.lang }) }).catch(() => {});
        }
        speak(`${lang.label}`);
      });
      container.appendChild(btn);

      const opt = document.createElement("option");
      opt.value = lang.code;
      opt.textContent = `${lang.native} (${lang.label})`;
      setupSelect.appendChild(opt);
    });
    setupSelect.value = state.lang;
  }

  function applyTranslations() {
    renderLanguageSelectors();

    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      el.textContent = t(key);
    });

    document.getElementById("recipientInput").placeholder = t("recipientPlaceholder");
    document.getElementById("noteInput").placeholder = t("notePlaceholder");
    document.getElementById("messageInput").placeholder = t("checkerPlaceholder");
    document.getElementById("qrManualInput").placeholder = t("scanPastePlaceholder");
    document.getElementById("contactSearchInput").placeholder = t("searchContactPlaceholder");
    document.getElementById("newTrustedNameInput").placeholder = t("trustedAddPlaceholder");
    document.getElementById("familyWordInput").placeholder = t("familyWordPlaceholder");

    const balStr = `₹${state.balance.toLocaleString("en-IN")}`;
    const maskedOrVal = state.balanceVisible ? balStr : "₹•••••";
    const toggleLbl = state.balanceVisible ? t("hideBalanceBtn") : t("checkBalanceBtn");
    document.getElementById("balanceDisplay").textContent = maskedOrVal;
    document.getElementById("toggleBalanceBtn").textContent = toggleLbl;
    document.getElementById("historyBalanceDisplay").textContent = maskedOrVal;
    document.getElementById("historyToggleBalanceBtn").textContent = toggleLbl;
    document.getElementById("historyBankPill").textContent = `${state.profile.bankName} •••• ${state.profile.accLast4}`;
    document.getElementById("weeklySummaryText").textContent = t("weeklySummaryText", {
      safeCount: state.weeklySafeCount,
      blockedCount: state.weeklyBlockedCount
    });
    document.getElementById("capReadout").textContent = t("capLabel", {
      cap: state.dailyCap.toLocaleString("en-IN")
    });
    document.getElementById("secretWordDisplay").textContent = state.familyWord;
    document.getElementById("familyWordInput").value = state.familyWord;
    document.getElementById("capRangeInput").value = String(state.dailyCap);

    syncProfileIntoFormAndUI();
    renderHomePeopleRow();
    renderTrustedPayees();
    renderManageTrustedList();
    renderSmsInbox();
    renderHistory();
    renderSimulator();
    renderCyberLog();
  }

  function switchScreen(screenName, { silent = false } = {}) {
    if (!state.authenticated && screenName !== "setup") {
      screenName = "setup";
    }
    if (state.screen === "scan" && screenName !== "scan") {
      stopCameraScanner();
    }
    state.screen = screenName;
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    const target = document.getElementById(`screen-${screenName}`);
    if (target) target.classList.add("active");

    const showNav = state.authenticated && screenName !== "setup";
    document.getElementById("bottomNav").classList.toggle("hidden", !showNav);
    document.getElementById("ashaQuickRow").classList.toggle("hidden", !showNav);

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-nav") === screenName);
    });

    if (screenName === "pay" && state.callActive) {
      speak(t("callBannerTitle") + " " + t("callBannerMsg"));
      return;
    }

    if (!silent) {
      if (screenName === "history") {
        apiFetch("/api/transactions")
          .then((bundle) => {
            applyBundle(bundle);
            applyTranslations();
          })
          .catch(() => {});
        speak(
          state.balanceVisible
            ? `${t("historyTitle")}. ${t("balanceLabel")}: ₹${state.balance.toLocaleString("en-IN")}`
            : `${t("historyTitle")}. ${t("checkBalanceBtn")}`
        );
        return;
      }
      const navSpeechMap = {
        setup: "speakSetupReady",
        home: "speakNavHome",
        pay: "speakNavPay",
        scan: "speakNavScan",
        practice: "speakNavPractice",
        checker: "speakNavChecker",
        safety: "speakNavSafety"
      };
      if (navSpeechMap[screenName]) speak(t(navSpeechMap[screenName]));
    }
  }

  function setCallActive(active) {
    state.callActive = active;
    const toggleBtn = document.getElementById("demoCallToggleBtn");
    const stateText = document.getElementById("demoCallStateText");
    const banner = document.getElementById("callWarningBanner");

    toggleBtn.setAttribute("aria-pressed", active ? "true" : "false");
    stateText.textContent = active ? "ON" : "OFF";
    banner.classList.toggle("hidden", !active);

    if (active) {
      speak(t("callBannerTitle") + " " + t("callBannerMsg"));
    } else {
      speak(t("callBannerBtn"));
    }
  }

  function extractLinks(text) {
    const matches = String(text || "").match(/(?:https?:\/\/|www\.|bit\.ly\/|tinyurl\.com\/)[^\s]+/gi);
    return matches ? [...new Set(matches)] : [];
  }

  function defangLink(url) {
    return String(url)
      .replace(/^https?/i, (m) => (m.toLowerCase() === "https" ? "hxxps" : "hxxp"))
      .replace(/\./g, "[.]");
  }

  function renderRedirectBox(containerEl, target, reason, ticket, dispatchedAlerts) {
    if (!containerEl) return;
    const p = state.profile;
    const defangedTarget = defangLink(target);
    const familySkipped =
      dispatchedAlerts && dispatchedAlerts.family && dispatchedAlerts.family.status === "SKIPPED_NO_CONSENT";
    const familyMsg =
      (dispatchedAlerts && dispatchedAlerts.family && dispatchedAlerts.family.message) ||
      `URGENT FRAUD ALERT for ${p.elderName} (${p.bankName} ****${p.accLast4}): Blocked "${defangedTarget}". Reason: ${reason}. Ticket: ${ticket}`;
    const cyberMsg =
      (dispatchedAlerts && dispatchedAlerts.cyber && dispatchedAlerts.cyber.message) ||
      `CYBER FRAUD REPORT ${ticket}: Target ${defangedTarget}. Reason: ${reason}.`;
    const smsBody = encodeURIComponent(familyMsg);
    const cleanPhone = String(p.familyPhone || "").replace(/[^0-9+]/g, "");
    const sentBadge = `<span class="sent-pill">${escapeHtml(t("directSentBadge"))}</span>`;

    const familyHtml = familySkipped
      ? `<p>🔒 ${escapeHtml(t("familyPrivateNote"))}</p>`
      : `<p>👨‍👩‍👦 ${escapeHtml(t("familyRedirectLine", { familyName: p.familyName, familyPhone: p.familyPhone }))} ${sentBadge}</p>
         <div class="dispatch-msg-preview">${escapeHtml(familyMsg)}</div>`;

    containerEl.innerHTML = `
      <h4>🚨 ${escapeHtml(t("autoRedirectTitle"))}</h4>
      ${familyHtml}
      <p style="margin-top:8px;">🚓 ${escapeHtml(t("cyberRedirectLine", { ticket, cyberDept: p.cyberDept, cyberContact: p.cyberContact }))} ${sentBadge}</p>
      <div class="dispatch-msg-preview">${escapeHtml(cyberMsg)}</div>
      <div class="redirect-links-row">
        ${
          familySkipped
            ? ""
            : `<a class="redirect-link-btn sms" href="sms:${escapeHtml(cleanPhone)}?body=${smsBody}">${escapeHtml(t("openSmsAlertBtn"))}</a>`
        }
        <a class="redirect-link-btn" href="tel:1930">${escapeHtml(t("callCyberHelplineBtn"))}</a>
      </div>
    `;
    containerEl.classList.remove("hidden");
  }

  function renderCyberLog() {
    const list = document.getElementById("cyberLogList");
    if (!list) return;
    list.innerHTML = "";

    if (state.blockedLinks.length === 0 && state.cyberReports.length === 0) {
      const empty = document.createElement("p");
      empty.className = "helper-text";
      empty.textContent = t("cyberLogEmpty");
      list.appendChild(empty);
      return;
    }

    state.cyberReports.forEach((rep) => {
      const item = document.createElement("div");
      item.className = "cyber-log-item";
      item.innerHTML = `<strong>🚓 ${escapeHtml(rep.ticket)} • ${escapeHtml(rep.time || "")}</strong>
        <span>${escapeHtml(rep.target)} — ${escapeHtml(rep.reason)}<br/>
        → ${escapeHtml(rep.familyNotified || state.profile.familyName)} &amp; ${escapeHtml(rep.cyberDesk || state.profile.cyberDept)}</span>`;
      list.appendChild(item);
    });

    state.blockedLinks.forEach((blk) => {
      const item = document.createElement("div");
      item.className = "cyber-log-item";
      item.innerHTML = `<strong>🚫 ${escapeHtml(t("blockedLinkBadge"))} • ${escapeHtml(blk.time || "")}</strong>
        <span>${escapeHtml(blk.defanged)} (${escapeHtml(blk.reason)})</span>`;
      list.appendChild(item);
    });
  }

  function openCyberReportModal(target, reason) {
    state.lastDetectedThreat = { target, reason };
    document.getElementById("cyberReportTargetText").textContent = defangLink(target);
    document.getElementById("cyberReportReasonText").textContent = reason;
    document.getElementById("cyberReportResult").classList.add("hidden");
    document.getElementById("confirmCyberSendBtn").classList.remove("hidden");
    document.getElementById("cyberReportModal").classList.remove("hidden");
    speak(t("cyberReportModalTitle"));
  }

  async function submitCyberReport() {
    const threat = state.lastDetectedThreat || {
      target: "Suspicious sender",
      reason: "Manual scam escalation"
    };
    try {
      const res = await apiFetch("/api/cyber-reports", {
        method: "POST",
        body: JSON.stringify({ target: threat.target, reason: threat.reason, quarantine: true })
      });
      applyBundle(res);
      applyTranslations();
      const ticket = res.ticket || "CYB-2026-LOGGED";
      document.getElementById("cyberSentHeading").textContent = t("cyberReportSentTitle");
      const msg = t("cyberReportSentMsg", { ticket, target: defangLink(threat.target) });
      document.getElementById("cyberSentBody").textContent = msg;
      document.getElementById("cyberReportResult").classList.remove("hidden");
      document.getElementById("confirmCyberSendBtn").classList.add("hidden");
      speak(msg);
    } catch (err) {
      speak(err.message);
    }
  }

  function handleAshaIntent(rawSpeech) {
    const text = String(rawSpeech || "").toLowerCase();
    if (/(pay|send|money|पैसा|पैसे|भुगतान|அனுப்பு|பணம்|ಪಾವತಿಸಿ|ಹಣ|చెల్లించు|డబ్బు)/i.test(text)) {
      switchScreen("pay");
      return;
    }
    if (/(scan|qr|camera|स्कैन|ஸ்கேன்|ಸ್ಕ್ಯಾನ್|స్కాన్)/i.test(text)) {
      switchScreen("scan");
      return;
    }
    if (/(check|message|sms|whatsapp|लिंक|संदेश|செய்தி|ಸಂದೇಶ|సందేశం)/i.test(text)) {
      switchScreen("checker");
      return;
    }
    if (/(practice|scam|simulator|अभ्यास|பயிற்சி|ಅಭ್ಯಾಸ|అభ్యాసం)/i.test(text)) {
      switchScreen("practice");
      return;
    }
    if (/(history|balance|passbook|इतिहास|बैलेंस|வரலாறு|இருப்பு|ಇತಿಹಾಸ|ಬ್ಯಾಲೆನ್ಸ್|చరిత్ర|బ్యాలెన్స్)/i.test(text)) {
      switchScreen("history");
      return;
    }
    if (/(cyber|block|report|log|safety|साइबर|சைபர்|ಸೈಬರ್|సైబర్)/i.test(text)) {
      switchScreen("safety");
      return;
    }
    if (/(help|asha|मदद|आशा|உதவி|ಆಶಾ|ಸಹಾಯ|సహాయం)/i.test(text)) {
      speak(t("ashaReplyHelp"));
      return;
    }
    speak(t("ashaReplyUnknown", { heard: rawSpeech }));
  }

  function startAshaMic() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const micBtn = document.getElementById("ashaMicBtn");
    if (!SpeechRec) {
      speak(t("ashaVoiceNotSupported"));
      return;
    }
    try {
      const rec = new SpeechRec();
      const langObj = window.SURAKSHA_LANGS.find((l) => l.code === state.lang);
      rec.lang = langObj ? langObj.ttsLang : "en-IN";
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      micBtn.classList.add("listening");
      speak(t("ashaListening"));

      rec.onresult = (event) => {
        micBtn.classList.remove("listening");
        handleAshaIntent(event.results[0][0].transcript);
      };
      rec.onerror = () => {
        micBtn.classList.remove("listening");
        speak(t("ashaVoiceNotSupported"));
      };
      rec.onend = () => micBtn.classList.remove("listening");
      rec.start();
    } catch (_err) {
      micBtn.classList.remove("listening");
      speak(t("ashaVoiceNotSupported"));
    }
  }

  function renderHomePeopleRow() {
    const row = document.getElementById("homePeopleRow");
    if (!row) return;
    row.innerHTML = "";
    state.trustedPayees.forEach((payee) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "person-bubble";
      btn.innerHTML = `
        <span class="person-circle" aria-hidden="true">${payee.icon || "👤"}</span>
        <span class="person-label">${escapeHtml(payee.name)}</span>
      `;
      btn.addEventListener("click", () => {
        startPaymentCheck({
          recipient: payee.name,
          upi: payee.upi,
          amount: payee.defaultAmount,
          note: "",
          isTrusted: true,
          addAfter: false
        });
      });
      row.appendChild(btn);
    });
  }

  function renderSmsInbox() {
    const list = document.getElementById("smsInboxList");
    if (!list) return;
    list.innerHTML = "";
    const inboxItems = [
      {
        id: "sms-collect",
        sender: "UPI Collect Request (Unknown)",
        time: "Just now",
        text: "URGENT Collect request ₹49,999: Your KYC expires today. Approve collect request or share OTP to avoid blocking!",
        link: null,
        isCollectScam: true
      },
      {
        id: "sms-kyc",
        sender: "VK-SBIALERT (Unknown)",
        time: "2m ago",
        text: window.SAMPLE_MESSAGES.scam[state.lang] || window.SAMPLE_MESSAGES.scam.en,
        link: "http://bit.ly/sbi-kyc-update"
      },
      {
        id: "sms-prize",
        sender: "AD-WINPRIZE",
        time: "18m ago",
        text: "Congratulations! You won ₹5,000 cashback reward. Click http://tinyurl.com/claim-5000 and enter PIN to claim urgently!",
        link: "http://tinyurl.com/claim-5000"
      },
      {
        id: "sms-milk",
        sender: "Ramesh Dairy (Trusted)",
        time: "1h ago",
        text: window.SAMPLE_MESSAGES.safe[state.lang] || window.SAMPLE_MESSAGES.safe.en,
        link: null,
        safeBill: { recipient: "Ramesh (Milkman)", upi: "ramesh.dairy@upi", amount: 950, isTrusted: true }
      },
      {
        id: "sms-family",
        sender: `${state.profile.familyName} (${state.profile.familyRelation})`,
        time: "3h ago",
        text: `Hi ${state.profile.elderName}, reached home safely. Call me anytime if you need help!`,
        link: null
      }
    ];

    inboxItems.forEach((item) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = "sms-card";
      card.innerHTML = `
        <div class="sms-card-head">
          <span class="sms-sender">${escapeHtml(item.sender)}</span>
          <span class="sms-time">${escapeHtml(item.time)}</span>
        </div>
        <p class="sms-body">${escapeHtml(item.text)}</p>
        ${
          item.link
            ? `<span class="sms-link-pill">🔗 ${escapeHtml(item.link)}</span>`
            : `<span class="sms-link-pill">📩 ${escapeHtml(t("smsTapActionHint"))}</span>`
        }
      `;
      card.addEventListener("click", () => {
        if (item.isCollectScam) {
          startPaymentCheck({
            recipient: "KYC Collect Request",
            upi: "kyc-collect@upi",
            amount: 49999,
            note: "URGENT Collect request — Share OTP",
            isTrusted: false,
            addAfter: false
          });
          return;
        }
        document.getElementById("messageInput").value = item.text;
        checkMessageText(item.text, item.safeBill || null);
      });
      list.appendChild(card);
    });
  }

  function renderHistory() {
    const list = document.getElementById("historyList");
    if (!list) return;
    list.innerHTML = "";
    if (!state.transactions || state.transactions.length === 0) {
      const empty = document.createElement("p");
      empty.className = "helper-text";
      empty.textContent = t("historyEmpty");
      list.appendChild(empty);
      return;
    }

    state.transactions.forEach((tx) => {
      const row = document.createElement("div");
      row.className = "history-item";
      const isPaid = tx.status === "completed";
      const rawAmt = Number(tx.amount || 0);
      const amtDisplay = !state.balanceVisible
        ? "₹••••"
        : rawAmt > 0
          ? `${isPaid ? "-" : ""}₹${rawAmt.toLocaleString("en-IN")}`
          : "₹0";
      row.innerHTML = `
        <div class="history-left">
          <strong>${isPaid ? "✅" : "🛡️"} ${escapeHtml(tx.recipient)}</strong>
          <small>${escapeHtml(tx.upi || "")} • ${escapeHtml(tx.time || "")}</small>
        </div>
        <div class="history-right">
          <span class="history-amt">${amtDisplay}</span>
          <span class="history-badge ${isPaid ? "paid" : "blocked"}">${escapeHtml(
            isPaid ? t("historyPaidBadge") : t("historyBlockedBadge")
          )}</span>
        </div>
      `;
      list.appendChild(row);
    });
  }

  function renderTrustedPayees() {
    const grid = document.getElementById("trustedPayeesGrid");
    grid.innerHTML = "";
    const q = (state.contactSearchQuery || "").trim().toLowerCase();
    const filtered = state.trustedPayees.filter(
      (p) => !q || p.name.toLowerCase().includes(q) || p.upi.toLowerCase().includes(q)
    );

    if (filtered.length === 0 && q) {
      const empty = document.createElement("p");
      empty.className = "helper-text";
      empty.textContent = `No trusted contact matching "${state.contactSearchQuery}". Enter details below to pay safely.`;
      grid.appendChild(empty);
      return;
    }

    filtered.forEach((payee) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "trusted-item";
      btn.innerHTML = `
        <span class="trusted-left">
          <span class="trusted-avatar" aria-hidden="true">${payee.icon || "👤"}</span>
          <span>
            <span class="trusted-name">${escapeHtml(payee.name)}</span>
            <span class="trusted-meta">✓ ${escapeHtml(t("trustedBadge"))} • ${escapeHtml(payee.upi)}</span>
          </span>
        </span>
        <span class="trusted-pay-pill">₹${payee.defaultAmount}</span>
      `;
      btn.addEventListener("click", () => {
        startPaymentCheck({
          recipient: payee.name,
          upi: payee.upi,
          amount: payee.defaultAmount,
          note: "",
          isTrusted: true,
          addAfter: false
        });
      });
      grid.appendChild(btn);
    });
  }

  function renderManageTrustedList() {
    const list = document.getElementById("manageTrustedList");
    list.innerHTML = "";
    state.trustedPayees.forEach((payee) => {
      const row = document.createElement("div");
      row.className = "manage-row";
      row.innerHTML = `<span>${payee.icon || "👤"} ${escapeHtml(payee.name)}</span>`;

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "remove-btn";
      removeBtn.textContent = t("removeBtn");
      removeBtn.addEventListener("click", async () => {
        try {
          const bundle = await apiFetch(`/api/trusted/${payee.id}`, { method: "DELETE" });
          applyBundle(bundle);
          applyTranslations();
          speak(`${payee.name} ${t("removeBtn")}`);
        } catch (err) {
          speak(err.message);
        }
      });

      row.appendChild(removeBtn);
      list.appendChild(row);
    });
  }

  function evaluatePayment(payment) {
    const reasons = [];
    let riskLevel = "safe";

    const haystack = `${payment.recipient} ${payment.upi || ""} ${payment.note || ""}`.toLowerCase();
    const matchedKeywords = window.SCAM_KEYWORDS.filter((kw) => haystack.includes(kw));

    if (state.callActive) {
      riskLevel = "high";
      reasons.push(t("ruleCallActive"));
    }
    if (matchedKeywords.length > 0) {
      riskLevel = "high";
      reasons.push(t("ruleKeywords", { words: matchedKeywords.slice(0, 3).join(", ") }));
    }
    if (!payment.isTrusted && payment.amount > state.dailyCap) {
      riskLevel = "high";
      reasons.push(
        t("ruleOverCap", {
          amount: payment.amount.toLocaleString("en-IN"),
          cap: state.dailyCap.toLocaleString("en-IN")
        })
      );
    } else if (!payment.isTrusted && payment.amount >= 5000) {
      riskLevel = "high";
      reasons.push(t("ruleHighAmountStranger", { amount: payment.amount.toLocaleString("en-IN") }));
    }
    if (!payment.isTrusted) {
      if (riskLevel === "safe") riskLevel = "caution";
      reasons.push(t("ruleFirstTime"));
    }
    return { riskLevel, reasons };
  }

  function updateHighRiskConfirmState() {
    const confirmBtn = document.getElementById("modalConfirmBtn");
    const ready = state.familyWordVerified && state.calmPauseRemaining <= 0;
    confirmBtn.disabled = !ready;
    confirmBtn.style.opacity = ready ? "1" : "0.5";
  }

  function startCalmPause() {
    if (calmPauseInterval) clearInterval(calmPauseInterval);
    state.calmPauseRemaining = 5;
    const banner = document.getElementById("calmPauseBanner");
    banner.textContent = t("calmPauseNotice", { sec: state.calmPauseRemaining });
    banner.classList.remove("hidden");
    updateHighRiskConfirmState();

    calmPauseInterval = setInterval(() => {
      state.calmPauseRemaining -= 1;
      if (state.calmPauseRemaining <= 0) {
        clearInterval(calmPauseInterval);
        calmPauseInterval = null;
        banner.classList.add("hidden");
        updateHighRiskConfirmState();
      } else {
        banner.textContent = t("calmPauseNotice", { sec: state.calmPauseRemaining });
      }
    }, 1000);
  }

  function startPaymentCheck(payment) {
    const evaluation = evaluatePayment(payment);
    state.pendingPayment = { ...payment, ...evaluation };
    state.familyWordVerified = false;
    if (calmPauseInterval) {
      clearInterval(calmPauseInterval);
      calmPauseInterval = null;
    }
    state.calmPauseRemaining = 0;

    const modal = document.getElementById("safetyModal");
    const iconEl = document.getElementById("modalStatusIcon");
    const titleEl = document.getElementById("modalTitle");
    const descEl = document.getElementById("modalDesc");
    const reasonsEl = document.getElementById("modalReasonsList");
    const calmBanner = document.getElementById("calmPauseBanner");
    const familyBox = document.getElementById("familyWordChallenge");
    const redirectBox = document.getElementById("modalRedirectBox");
    const mainActions = document.getElementById("modalMainActions");
    const doneActions = document.getElementById("modalDoneActions");
    const reportCyberBtn = document.getElementById("modalReportCyberBtn");
    const confirmBtn = document.getElementById("modalConfirmBtn");

    reasonsEl.innerHTML = "";
    calmBanner.classList.add("hidden");
    redirectBox.classList.add("hidden");
    reportCyberBtn.classList.add("hidden");
    mainActions.classList.remove("hidden");
    doneActions.classList.add("hidden");

    confirmBtn.textContent = t("confirmPayBtn", {
      amount: payment.amount.toLocaleString("en-IN")
    });

    if (evaluation.riskLevel === "safe") {
      // Constraint #3: Normal safe payment goes straight to UPI PIN (no extra modal step)
      openUpiPinModal({ isTrustedSafe: true });
      return;
    }

    iconEl.textContent = evaluation.riskLevel === "high" ? "🚨" : "⚠️";
    titleEl.textContent =
      evaluation.riskLevel === "high" ? t("statusWarningTitle") : t("statusCautionTitle");
    descEl.textContent = `${payment.recipient} • ₹${payment.amount.toLocaleString("en-IN")}`;
    state.lastDetectedThreat = {
      target: payment.upi || payment.recipient,
      reason: evaluation.reasons.join("; ")
    };

    evaluation.reasons.forEach((reason) => {
      const li = document.createElement("li");
      li.textContent = reason;
      reasonsEl.appendChild(li);
    });
    reasonsEl.classList.remove("hidden");

    if (evaluation.riskLevel === "high") {
      familyBox.classList.remove("hidden");
      startCalmPause();
    } else {
      familyBox.classList.add("hidden");
      confirmBtn.disabled = false;
      confirmBtn.style.opacity = "1";
    }

    speak(titleEl.textContent + ". " + evaluation.reasons[0]);
    modal.classList.remove("hidden");
  }

  function openUpiPinModal({ isTrustedSafe = false } = {}) {
    if (!state.pendingPayment) return;
    document.getElementById("safetyModal").classList.add("hidden");
    const p = state.pendingPayment;
    document.getElementById("upiPinTrustedBadge").classList.toggle("hidden", !isTrustedSafe);
    document.getElementById("upiPinSubtitle").textContent = t("upiPinSubtitle", {
      amount: p.amount.toLocaleString("en-IN"),
      name: p.recipient
    });
    document.getElementById("upiPinInput").value = "";
    document.getElementById("upiPinError").classList.add("hidden");
    updateUpiPinDots("");
    document.getElementById("upiPinModal").classList.remove("hidden");
    speak(isTrustedSafe ? `${t("trustedPinBadge")}. ${t("upiPinTitle")}` : t("upiPinTitle"));
  }

  function updateUpiPinDots(pinVal) {
    const dots = document.querySelectorAll("#upiPinDots .pin-dot");
    dots.forEach((dot, idx) => {
      dot.classList.toggle("filled", idx < pinVal.length);
    });
  }

  async function completePendingPayment(upiPin) {
    if (!state.pendingPayment) return;
    if (calmPauseInterval) {
      clearInterval(calmPauseInterval);
      calmPauseInterval = null;
    }
    const p = state.pendingPayment;
    try {
      const bundle = await apiFetch("/api/payments", {
        method: "POST",
        body: JSON.stringify({
          recipient: p.recipient,
          upi: p.upi,
          amount: p.amount,
          note: p.note,
          status: "completed",
          riskLevel: p.riskLevel,
          reasons: p.reasons,
          addAfter: p.addAfter,
          upiPin
        })
      });
      document.getElementById("upiPinModal").classList.add("hidden");
      document.getElementById("safetyModal").classList.remove("hidden");
      applyBundle(bundle);
      document.getElementById("modalStatusIcon").textContent = "💚";
      document.getElementById("modalTitle").textContent = t("paySuccessTitle");
      document.getElementById("modalDesc").textContent = t("paySuccessDesc", {
        amount: p.amount.toLocaleString("en-IN"),
        name: p.recipient
      });
      document.getElementById("modalReasonsList").classList.add("hidden");
      document.getElementById("calmPauseBanner").classList.add("hidden");
      document.getElementById("familyWordChallenge").classList.add("hidden");
      document.getElementById("modalRedirectBox").classList.add("hidden");
      document.getElementById("modalMainActions").classList.add("hidden");
      document.getElementById("modalDoneActions").classList.remove("hidden");
      document.getElementById("modalReportCyberBtn").classList.add("hidden");
      applyTranslations();
      speak(document.getElementById("modalDesc").textContent);
      state.pendingPayment = null;
    } catch (err) {
      const errEl = document.getElementById("upiPinError");
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
      speak(err.message);
    }
  }

  async function cancelPendingPayment(wasBlockedScam) {
    if (calmPauseInterval) {
      clearInterval(calmPauseInterval);
      calmPauseInterval = null;
    }
    const p = state.pendingPayment;
    const redirectBox = document.getElementById("modalRedirectBox");

    if (wasBlockedScam && p) {
      try {
        const bundle = await apiFetch("/api/payments", {
          method: "POST",
          body: JSON.stringify({
            recipient: p.recipient,
            upi: p.upi,
            amount: p.amount,
            note: p.note,
            status: "blocked",
            riskLevel: p.riskLevel,
            reasons: p.reasons
          })
        });
        applyBundle(bundle);
        renderRedirectBox(
          redirectBox,
          p.upi || p.recipient,
          (p.reasons && p.reasons[0]) || "Blocked risky payment",
          bundle.ticket || "CYB-2026-LOGGED",
          bundle.dispatchedAlerts
        );
      } catch (err) {
        speak(err.message);
      }
    } else {
      redirectBox.classList.add("hidden");
    }

    document.getElementById("modalStatusIcon").textContent = "🛡️";
    document.getElementById("modalTitle").textContent = t("payBlockedTitle");
    let desc = t("payBlockedDesc");
    if (wasBlockedScam && state.optInScamAlerts) {
      desc += ` (${state.profile.familyName} & ${state.profile.cyberDept} alerted)`;
    }
    document.getElementById("modalDesc").textContent = desc;
    document.getElementById("modalReasonsList").classList.add("hidden");
    document.getElementById("calmPauseBanner").classList.add("hidden");
    document.getElementById("familyWordChallenge").classList.add("hidden");
    document.getElementById("modalMainActions").classList.add("hidden");
    document.getElementById("modalDoneActions").classList.remove("hidden");
    document.getElementById("modalReportCyberBtn").classList.toggle("hidden", !wasBlockedScam);

    applyTranslations();
    speak(t("payBlockedTitle"));
    state.pendingPayment = null;
  }

  // QR Scanner with jsQR (works in Chrome, Edge, Firefox, Safari) + BarcodeDetector + File Upload
  function stopCameraScanner() {
    if (state.scanLoopTimer) {
      clearInterval(state.scanLoopTimer);
      state.scanLoopTimer = null;
    }
    if (state.cameraStream) {
      try {
        state.cameraStream.getTracks().forEach((tr) => tr.stop());
      } catch (_err) {
        // Ignore
      }
      state.cameraStream = null;
    }
    const video = document.getElementById("qrVideo");
    const placeholder = document.getElementById("scannerPlaceholder");
    if (video) video.classList.add("hidden");
    if (placeholder) placeholder.classList.remove("hidden");
    document.getElementById("stopCameraBtn").classList.add("hidden");
    document.getElementById("startCameraBtn").classList.remove("hidden");
  }

  function decodeCanvasWithJsQr(canvas) {
    if (typeof window.jsQR !== "function") return null;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx || canvas.width === 0 || canvas.height === 0) return null;
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
      inversionAttempts: "attemptBoth"
    });
    return code && code.data ? code.data : null;
  }

  async function startCameraScanner() {
    const statusText = document.getElementById("scannerStatusText");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      statusText.textContent = t("scanCameraUnavailable");
      speak(t("scanCameraUnavailable"));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
      state.cameraStream = stream;
      const video = document.getElementById("qrVideo");
      const canvas = document.getElementById("qrCanvas");
      video.srcObject = stream;
      video.classList.remove("hidden");
      document.getElementById("scannerPlaceholder").classList.add("hidden");
      document.getElementById("startCameraBtn").classList.add("hidden");
      document.getElementById("stopCameraBtn").classList.remove("hidden");
      speak(t("scanCameraActive"));

      const detector = "BarcodeDetector" in window ? new window.BarcodeDetector({ formats: ["qr_code"] }) : null;

      state.scanLoopTimer = setInterval(async () => {
        if (video.readyState < 2 || video.videoWidth === 0) return;
        let detectedValue = null;

        // 1. Primary cross-browser jsQR frame decode
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          detectedValue = decodeCanvasWithJsQr(canvas);
        }

        // 2. Native BarcodeDetector fallback
        if (!detectedValue && detector) {
          try {
            const codes = await detector.detect(video);
            if (codes && codes.length > 0 && codes[0].rawValue) {
              detectedValue = codes[0].rawValue;
            }
          } catch (_err) {
            // Ignore
          }
        }

        if (detectedValue) {
          stopCameraScanner();
          document.getElementById("qrManualInput").value = detectedValue;
          processScannedQr(detectedValue);
        }
      }, 280);
    } catch (_err) {
      statusText.textContent = t("scanCameraUnavailable");
      speak(t("scanCameraUnavailable"));
    }
  }

  function decodeQrFromImageFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        const canvas = document.getElementById("qrCanvas");
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

        let decoded = decodeCanvasWithJsQr(canvas);
        if (!decoded && "BarcodeDetector" in window) {
          try {
            const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
            const codes = await detector.detect(canvas);
            if (codes && codes.length > 0) decoded = codes[0].rawValue;
          } catch (_err) {
            // Ignore
          }
        }

        if (decoded) {
          document.getElementById("qrManualInput").value = decoded;
          processScannedQr(decoded);
        } else {
          const box = document.getElementById("scanResultBox");
          box.classList.remove("hidden", "safe");
          box.classList.add("scam");
          document.getElementById("scanResultTitle").textContent = "⚠️ QR Not Detected";
          document.getElementById("scanResultDesc").textContent = t("qrNoCodeFound");
          document.getElementById("scanRedirectBox").classList.add("hidden");
          speak(t("qrNoCodeFound"));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  async function processScannedQr(rawQr) {
    const text = (rawQr || "").trim();
    if (!text) return;

    const lower = text.toLowerCase();
    const box = document.getElementById("scanResultBox");
    const title = document.getElementById("scanResultTitle");
    const desc = document.getElementById("scanResultDesc");
    const redirectBox = document.getElementById("scanRedirectBox");

    box.classList.remove("hidden", "scam", "safe");
    redirectBox.classList.add("hidden");

    try {
      const res = await apiFetch("/api/scan", {
        method: "POST",
        body: JSON.stringify({ qrText: text })
      });
      if (res.bundle) applyBundle(res.bundle);

      if (res.isScam) {
        box.classList.add("scam");
        title.textContent = "🚨 " + t("scanScamTitle");
        desc.textContent = t("scanScamRule");
        renderRedirectBox(
          redirectBox,
          text,
          `Fake QR (${(res.hits && res.hits.join(", ")) || "scam link"})`,
          res.ticket || "CYB-2026-LOGGED",
          res.dispatchedAlerts
        );
        applyTranslations();
        speak(
          `${t("scanScamTitle")} ${t("directDispatchVoice", {
            familyName: state.profile.familyName,
            cyberDept: state.profile.cyberDept
          })}`
        );
        return;
      }
    } catch (err) {
      speak(err.message);
      return;
    }

    const matchedTrusted = state.trustedPayees.find(
      (p) => lower.includes(p.upi.toLowerCase()) || lower.includes(p.name.toLowerCase())
    );
    box.classList.add("safe");
    title.textContent = "✅ " + t("scanSafeTitle");
    const name = matchedTrusted ? matchedTrusted.name : text;
    const upi = matchedTrusted ? matchedTrusted.upi : text;
    const amount = matchedTrusted ? matchedTrusted.defaultAmount : 350;
    desc.textContent = `${name} • ₹${amount}`;
    speak(`${t("scanSafeTitle")}. ${name}`);
    startPaymentCheck({
      recipient: name,
      upi,
      amount,
      note: "QR Scan Payment",
      isTrusted: Boolean(matchedTrusted),
      addAfter: false
    });
  }

  // #1 Scam Simulator
  function renderSimulator() {
    const list = document.getElementById("simScenariosList");
    list.innerHTML = "";

    const scenarios = [
      {
        id: 1,
        title: t("simScenario1Title"),
        msg: t("simScenario1Msg"),
        safeLabel: t("simScenario1Safe"),
        riskLabel: t("simScenario1Risk"),
        safeFeedback: t("simScenario1FeedbackSafe"),
        riskFeedback: t("simScenario1FeedbackRisk")
      },
      {
        id: 2,
        title: t("simScenario2Title"),
        msg: t("simScenario2Msg"),
        safeLabel: t("simScenario2Safe"),
        riskLabel: t("simScenario2Risk"),
        safeFeedback: t("simScenario2FeedbackSafe"),
        riskFeedback: t("simScenario2FeedbackRisk")
      },
      {
        id: 3,
        title: t("simScenario3Title"),
        msg: t("simScenario3Msg"),
        safeLabel: t("simScenario3Safe"),
        riskLabel: t("simScenario3Risk"),
        safeFeedback: t("simScenario3FeedbackSafe"),
        riskFeedback: t("simScenario3FeedbackRisk")
      }
    ];

    const doneCount = Object.values(state.simResults).filter((v) => v === "safe").length;
    state.simScore = doneCount * 100;
    document.getElementById("simScoreValue").textContent = String(state.simScore);
    document.getElementById("simProgressBadge").textContent = t("simBadgeText", { done: doneCount });

    scenarios.forEach((sc) => {
      const card = document.createElement("div");
      card.className = "sim-card";
      const result = state.simResults[sc.id];

      card.innerHTML = `
        <h3>${escapeHtml(sc.title)}</h3>
        <p class="sim-quote">${escapeHtml(sc.msg)}</p>
        <div class="sim-choices"></div>
      `;

      const choicesDiv = card.querySelector(".sim-choices");

      const safeBtn = document.createElement("button");
      safeBtn.type = "button";
      safeBtn.className = "sim-choice-btn" + (result === "safe" ? " chosen-safe" : "");
      safeBtn.textContent = "✓ " + sc.safeLabel;
      safeBtn.addEventListener("click", () => {
        state.simResults[sc.id] = "safe";
        renderSimulator();
        speak(sc.safeFeedback);
      });

      const riskBtn = document.createElement("button");
      riskBtn.type = "button";
      riskBtn.className = "sim-choice-btn" + (result === "risk" ? " chosen-risk" : "");
      riskBtn.textContent = "✗ " + sc.riskLabel;
      riskBtn.addEventListener("click", () => {
        state.simResults[sc.id] = "risk";
        renderSimulator();
        speak(sc.riskFeedback);
      });

      choicesDiv.appendChild(safeBtn);
      choicesDiv.appendChild(riskBtn);

      if (result) {
        const fb = document.createElement("div");
        fb.className = `sim-feedback ${result}`;
        fb.textContent = result === "safe" ? sc.safeFeedback : sc.riskFeedback;
        card.appendChild(fb);
      }

      list.appendChild(card);
    });
  }

  async function checkMessageText(rawText, safeBill = null) {
    const text = (rawText || "").trim();
    if (!text) return;

    const box = document.getElementById("checkerResultBox");
    const title = document.getElementById("checkerResultTitle");
    const reason = document.getElementById("checkerResultReason");
    const blockedBox = document.getElementById("blockedLinkBox");
    const blockedCode = document.getElementById("blockedLinkCode");
    const redirectBox = document.getElementById("checkerRedirectBox");
    const paySafeBtn = document.getElementById("checkerPaySafeBtn");
    const actionRow = document.getElementById("checkerActionRow");

    try {
      const res = await apiFetch("/api/messages/check", {
        method: "POST",
        body: JSON.stringify({ text })
      });
      if (res.bundle) applyBundle(res.bundle);

      box.classList.remove("hidden", "scam", "safe");
      if (res.isScam) {
        box.classList.add("scam");
        title.textContent = "🚨 " + t("checkerResultScam");
        const reasonStr = res.hits && res.hits.length > 0 ? res.hits.join(", ") : "SUSPICIOUS LINK";
        reason.textContent = t("checkerReasonScamPrefix") + reasonStr;

        const targetToBlock = (res.links && res.links[0]) || text.slice(0, 60);
        state.lastDetectedThreat = { target: targetToBlock, reason: reasonStr };

        if (res.links && res.links.length > 0 && res.defangedLink) {
          blockedCode.textContent = res.defangedLink;
          blockedBox.classList.remove("hidden");
        } else {
          blockedBox.classList.add("hidden");
        }

        renderRedirectBox(
          redirectBox,
          targetToBlock,
          reasonStr,
          res.ticket || "CYB-2026-LOGGED",
          res.dispatchedAlerts
        );
        paySafeBtn.classList.add("hidden");
        actionRow.classList.remove("hidden");
        applyTranslations();

        speak(
          (res.defangedLink ? t("autoBlockNotice", { link: res.defangedLink }) : t("checkerResultScam")) +
            ". " +
            t("directDispatchVoice", {
              familyName: state.profile.familyName,
              cyberDept: state.profile.cyberDept
            })
        );
      } else {
        box.classList.add("safe");
        title.textContent = "✅ " + t("checkerResultSafe");
        reason.textContent = t("checkerReasonSafe");
        blockedBox.classList.add("hidden");
        redirectBox.classList.add("hidden");
        actionRow.classList.add("hidden");
        if (safeBill) {
          paySafeBtn.textContent = `${t("confirmPayBtn", { amount: safeBill.amount })} (${safeBill.recipient})`;
          paySafeBtn.onclick = () => startPaymentCheck({ ...safeBill, note: "Verified Bill SMS", addAfter: false });
          paySafeBtn.classList.remove("hidden");
        } else {
          paySafeBtn.classList.add("hidden");
        }
        speak(t("checkerResultSafe") + ". " + t("checkerReasonSafe"));
      }
      if (typeof box.scrollIntoView === "function") {
        box.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    } catch (err) {
      speak(err.message);
    }
  }

  async function logoutUser() {
    stopCameraScanner();
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } catch (_err) {
      // Ignore network errors during logout
    }
    state.authenticated = false;
    state.editingProfile = false;
    state.balanceVisible = false;
    state.profile = { ...DEFAULT_PROFILE };
    applyTranslations();
    setAuthMode("login");
    switchScreen("setup", { silent: true });
    speak(t("loggedOutToast"));
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function bindAutoNarration() {
    document.addEventListener("focusin", (e) => {
      const el = e.target;
      if (!el || !el.matches) return;
      if (el.matches("input, textarea, select")) {
        const id = el.getAttribute("id");
        let labelText = "";
        if (id) {
          const lbl = document.querySelector(`label[for="${id}"]`);
          if (lbl) labelText = lbl.textContent.trim();
        }
        if (!labelText) labelText = el.getAttribute("placeholder") || "";
        if (labelText) speak(labelText, { force: false });
      }
    });

    document.addEventListener("change", (e) => {
      const el = e.target;
      if (el && el.matches && el.matches('input[type="checkbox"]')) {
        const parentLabel = el.closest("label");
        const labelText = parentLabel ? parentLabel.textContent.trim() : "";
        if (labelText) speak(`${labelText}: ${el.checked ? "ON" : "OFF"}`);
      }
    });
  }

  function bindEvents() {
    // Auth Tabs
    document.getElementById("tabLoginBtn").addEventListener("click", () => {
      setAuthMode("login");
      speak(t("loginTitle"));
    });
    document.getElementById("tabRegisterBtn").addEventListener("click", () => {
      setAuthMode("register");
      speak(t("setupTitle"));
    });

    // Login Submit
    document.getElementById("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      showAuthError("");
      const phone = document.getElementById("loginPhone").value.trim();
      const password = document.getElementById("loginPassword").value;
      try {
        const bundle = await apiFetch("/api/auth/login", {
          method: "POST",
          body: JSON.stringify({ phone, password })
        });
        state.editingProfile = false;
        state.balanceVisible = false;
        applyBundle(bundle);
        applyTranslations();
        if (!(await processPendingRedirectInspection())) {
          switchScreen("home");
        }
      } catch (err) {
        showAuthError(err.message);
      }
    });

    // Register / Update Profile Submit
    document.getElementById("setupLangSelect").addEventListener("change", (e) => {
      state.lang = e.target.value;
      state.profile.lang = state.lang;
      applyTranslations();
      speak(t("speakSetupReady"));
    });

    document.getElementById("accountSetupForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      showAuthError("");
      const payload = {
        elderName: document.getElementById("setupElderName").value.trim(),
        elderPhone: document.getElementById("setupElderPhone").value.trim(),
        password: document.getElementById("setupPassword").value,
        lang: document.getElementById("setupLangSelect").value || "en",
        bankName: document.getElementById("setupBankName").value.trim(),
        accLast4: document.getElementById("setupAccLast4").value.trim(),
        upiId: document.getElementById("setupUpiId").value.trim(),
        familyWord: document.getElementById("setupFamilyWord").value.trim(),
        familyName: document.getElementById("setupFamilyName").value.trim(),
        familyRelation: document.getElementById("setupFamilyRelation").value.trim(),
        familyPhone: document.getElementById("setupFamilyPhone").value.trim(),
        cyberDept: document.getElementById("setupCyberDept").value.trim(),
        cyberContact: document.getElementById("setupCyberContact").value.trim(),
        optInScamAlerts: document.getElementById("setupFamilyConsentCheck").checked
      };

      try {
        if (state.editingProfile) {
          const bundle = await apiFetch("/api/profile", { method: "PUT", body: JSON.stringify(payload) });
          state.editingProfile = false;
          applyBundle(bundle);
          applyTranslations();
          switchScreen("home");
        } else {
          const res = await apiFetch("/api/auth/register", { method: "POST", body: JSON.stringify(payload) });
          document.getElementById("loginPhone").value = res.phone || payload.elderPhone;
          document.getElementById("loginPassword").value = "";
          setAuthMode("login", { keepSuccess: true });
          showAuthSuccess(t("accountCreatedLoginMsg"));
          speak(t("accountCreatedLoginMsg"));
        }
      } catch (err) {
        showAuthError(err.message);
      }
    });

    // Show / Hide PIN toggles
    [
      ["toggleLoginPwBtn", "loginPassword"],
      ["toggleSetupPwBtn", "setupPassword"]
    ].forEach(([btnId, inputId]) => {
      document.getElementById(btnId).addEventListener("click", () => {
        const inp = document.getElementById(inputId);
        const btn = document.getElementById(btnId);
        const show = inp.type === "password";
        inp.type = show ? "text" : "password";
        btn.textContent = show ? t("hidePinBtn") : t("showPinBtn");
      });
    });

    // Logout buttons
    document.getElementById("logoutBtn").addEventListener("click", logoutUser);
    document.getElementById("safetyLogoutBtn").addEventListener("click", logoutUser);

    // Demo Drawer Toggle
    document.getElementById("toggleDemoDrawerBtn").addEventListener("click", () => {
      const drawer = document.getElementById("demoDrawer");
      const nowHidden = drawer.classList.toggle("hidden");
      document.getElementById("toggleDemoDrawerBtn").setAttribute("aria-expanded", nowHidden ? "false" : "true");
      speak(t("demoToolsBtn"));
    });

    document.querySelectorAll("[data-nav]").forEach((el) => {
      el.addEventListener("click", () => switchScreen(el.getAttribute("data-nav")));
    });

    document.getElementById("helpMeBtn").addEventListener("click", () => {
      const map = {
        setup: "speakSetupReady",
        home: "helpScreenHome",
        pay: "helpScreenPay",
        scan: "speakNavScan",
        practice: "helpScreenPractice",
        safety: "helpScreenSafety",
        checker: "helpScreenChecker"
      };
      speak(t(map[state.screen] || "helpScreenHome"));
    });

    document.getElementById("callFamilyBtn").addEventListener("click", () => {
      speak(`${t("btnBigHelp")}: ${state.profile.familyName} (${state.profile.familyPhone})`);
    });

    document.getElementById("weeklyVoiceBtn").addEventListener("click", () => {
      speak(
        t("weeklySummaryText", {
          safeCount: state.weeklySafeCount,
          blockedCount: state.weeklyBlockedCount
        })
      );
    });

    document.getElementById("weeklyShareToggle").addEventListener("change", (e) => {
      state.shareWeeklyReport = e.target.checked;
      apiFetch("/api/profile", {
        method: "PUT",
        body: JSON.stringify({ shareWeeklyReport: state.shareWeeklyReport })
      }).catch(() => {});
      speak(state.shareWeeklyReport ? t("weeklySharedToast") : t("weeklyPrivateToast"));
    });

    document.getElementById("demoCallToggleBtn").addEventListener("click", () => {
      setCallActive(!state.callActive);
    });

    document.getElementById("endCallBannerBtn").addEventListener("click", () => {
      setCallActive(false);
    });

    document.getElementById("demoQuickScamBtn").addEventListener("click", () => {
      if (!state.authenticated) return;
      switchScreen("pay", { silent: true });
      document.getElementById("recipientInput").value = "kyc-verify-desk@upi";
      document.getElementById("amountInput").value = "5000";
      document.getElementById("noteInput").value = "Urgent KYC verification";
      startPaymentCheck({
        recipient: "kyc-verify-desk@upi",
        upi: "kyc-verify-desk@upi",
        amount: 5000,
        note: "Urgent KYC verification",
        isTrusted: false,
        addAfter: false
      });
    });

    document.getElementById("demoCollectScamBtn").addEventListener("click", () => {
      if (!state.authenticated) return;
      startPaymentCheck({
        recipient: "KYC Collect Request",
        upi: "kyc-collect@upi",
        amount: 49999,
        note: "URGENT Collect request — Share OTP",
        isTrusted: false,
        addAfter: false
      });
    });

    document.getElementById("customPayForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const recipient = document.getElementById("recipientInput").value.trim();
      const amount = Number(document.getElementById("amountInput").value) || 0;
      const note = document.getElementById("noteInput").value.trim();
      const addAfter = document.getElementById("addTrustedCheck").checked;
      if (!recipient || amount <= 0) return;

      const matchedTrusted = state.trustedPayees.find(
        (p) =>
          p.name.toLowerCase() === recipient.toLowerCase() ||
          p.upi.toLowerCase() === recipient.toLowerCase()
      );

      startPaymentCheck({
        recipient: matchedTrusted ? matchedTrusted.name : recipient,
        upi: matchedTrusted ? matchedTrusted.upi : recipient,
        amount,
        note,
        isTrusted: Boolean(matchedTrusted),
        addAfter
      });
    });

    // QR Scanner Controls
    document.getElementById("startCameraBtn").addEventListener("click", startCameraScanner);
    document.getElementById("stopCameraBtn").addEventListener("click", () => {
      stopCameraScanner();
      speak(t("stopCameraBtn"));
    });
    document.getElementById("qrFileInput").addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) decodeQrFromImageFile(file);
    });
    document.getElementById("scanSafeQrBtn").addEventListener("click", () => {
      const sample = "upi://pay?pa=ramesh.dairy@upi&pn=Ramesh%20(Milkman)&am=350";
      document.getElementById("qrManualInput").value = sample;
      processScannedQr(sample);
    });
    document.getElementById("scanScamQrBtn").addEventListener("click", () => {
      const sample = "upi://pay?pa=claim-cashback@upi&pn=Prize%20Refund%205000&am=5000&tn=Urgent%20Cashback%20Claim";
      document.getElementById("qrManualInput").value = sample;
      processScannedQr(sample);
    });
    document.getElementById("verifyQrBtn").addEventListener("click", () => {
      processScannedQr(document.getElementById("qrManualInput").value);
    });

    // Modal Actions
    document.getElementById("wordKnownBtn").addEventListener("click", () => {
      state.familyWordVerified = true;
      updateHighRiskConfirmState();
      speak(t("familyWordKnownBtn"));
    });
    document.getElementById("wordFailedBtn").addEventListener("click", () => cancelPendingPayment(true));
    document.getElementById("modalConfirmBtn").addEventListener("click", openUpiPinModal);
    document.getElementById("modalCancelBtn").addEventListener("click", () => {
      const hasReasons = !document.getElementById("modalReasonsList").classList.contains("hidden");
      cancelPendingPayment(hasReasons);
    });
    document.getElementById("modalBackHomeBtn").addEventListener("click", () => {
      document.getElementById("safetyModal").classList.add("hidden");
      switchScreen("home");
    });

    // Balance Show/Hide (Home & History)
    const toggleBalanceHandler = () => {
      state.balanceVisible = !state.balanceVisible;
      applyTranslations();
      speak(state.balanceVisible ? `₹${state.balance.toLocaleString("en-IN")}` : t("hideBalanceBtn"));
    };
    document.getElementById("toggleBalanceBtn").addEventListener("click", toggleBalanceHandler);
    document.getElementById("historyToggleBalanceBtn").addEventListener("click", toggleBalanceHandler);

    // Contact Search + On-Screen Keyboard
    const searchInput = document.getElementById("contactSearchInput");
    searchInput.addEventListener("input", () => {
      state.contactSearchQuery = searchInput.value;
      renderTrustedPayees();
    });
    document.getElementById("toggleKeyboardBtn").addEventListener("click", () => {
      const kb = document.getElementById("onScreenKeyboard");
      const hidden = kb.classList.toggle("hidden");
      speak(t("keyboardToggleBtn") + (hidden ? " OFF" : " ON"));
    });
    document.querySelectorAll(".kb-key").forEach((keyBtn) => {
      keyBtn.addEventListener("click", () => {
        const key = keyBtn.getAttribute("data-key");
        let val = searchInput.value;
        if (key === "BACK") {
          val = val.slice(0, -1);
        } else if (key === "CLEAR") {
          val = "";
        } else if (key === "SPACE") {
          val += " ";
        } else {
          val += key.toLowerCase();
        }
        searchInput.value = val;
        state.contactSearchQuery = val;
        renderTrustedPayees();
        if (val) document.getElementById("recipientInput").value = val;
      });
    });

    // Secret UPI PIN Keypad Modal
    const upiPinInp = document.getElementById("upiPinInput");
    upiPinInp.addEventListener("input", () => updateUpiPinDots(upiPinInp.value));
    document.querySelectorAll(".pin-key").forEach((btn) => {
      btn.addEventListener("click", () => {
        const k = btn.getAttribute("data-pin");
        let val = upiPinInp.value;
        if (k === "CLEAR") val = "";
        else if (k === "BACK") val = val.slice(0, -1);
        else if (val.length < 12) val += k;
        upiPinInp.value = val;
        updateUpiPinDots(val);
      });
    });
    document.getElementById("submitUpiPinBtn").addEventListener("click", () => {
      const pin = upiPinInp.value.trim();
      if (pin.length < 4) {
        const errEl = document.getElementById("upiPinError");
        errEl.textContent = t("upiPinInvalidMsg");
        errEl.classList.remove("hidden");
        speak(t("upiPinInvalidMsg"));
        return;
      }
      completePendingPayment(pin);
    });
    document.getElementById("cancelUpiPinBtn").addEventListener("click", () => {
      document.getElementById("upiPinModal").classList.add("hidden");
      cancelPendingPayment(false);
    });

    // Asha Employee Controls
    document.getElementById("ashaMicBtn").addEventListener("click", startAshaMic);
    document.querySelectorAll("[data-asha-cmd]").forEach((btn) => {
      btn.addEventListener("click", () => handleAshaIntent(btn.getAttribute("data-asha-cmd")));
    });

    // Manual Block & Cyber Reports
    document.getElementById("manualBlockLinkBtn").addEventListener("click", async () => {
      const threat = state.lastDetectedThreat || {
        target: document.getElementById("messageInput").value.trim().slice(0, 60) || "Suspicious message",
        reason: "Manual block by user"
      };
      try {
        const res = await apiFetch("/api/cyber-reports", {
          method: "POST",
          body: JSON.stringify({ target: threat.target, reason: threat.reason, quarantine: true })
        });
        applyBundle(res);
        applyTranslations();
        const defanged = res.defangedTarget || defangLink(threat.target);
        document.getElementById("blockedLinkCode").textContent = defanged;
        document.getElementById("blockedLinkBox").classList.remove("hidden");
        speak(t("linkBlockedConfirm", { link: defanged }));
      } catch (err) {
        speak(err.message);
      }
    });

    document.getElementById("checkerReportCyberBtn").addEventListener("click", () => {
      const threat = state.lastDetectedThreat || {
        target: document.getElementById("messageInput").value.trim().slice(0, 60) || "Suspicious SMS/WhatsApp",
        reason: document.getElementById("checkerResultReason").textContent
      };
      openCyberReportModal(threat.target, threat.reason);
    });

    document.getElementById("modalReportCyberBtn").addEventListener("click", () => {
      document.getElementById("safetyModal").classList.add("hidden");
      const threat = state.lastDetectedThreat || {
        target: "Suspicious UPI ID",
        reason: "Blocked risky payment"
      };
      openCyberReportModal(threat.target, threat.reason);
    });

    document.getElementById("confirmCyberSendBtn").addEventListener("click", submitCyberReport);
    document.getElementById("closeCyberModalBtn").addEventListener("click", () => {
      document.getElementById("cyberReportModal").classList.add("hidden");
      switchScreen("home");
    });

    document.getElementById("simResetBtn").addEventListener("click", () => {
      state.simResults = { 1: null, 2: null, 3: null };
      renderSimulator();
      speak(t("simResetBtn"));
    });

    document.getElementById("loadScamSampleBtn").addEventListener("click", () => {
      const msg = window.SAMPLE_MESSAGES.scam[state.lang] || window.SAMPLE_MESSAGES.scam.en;
      document.getElementById("messageInput").value = msg;
      checkMessageText(msg);
    });

    document.getElementById("loadSafeSampleBtn").addEventListener("click", () => {
      const msg = window.SAMPLE_MESSAGES.safe[state.lang] || window.SAMPLE_MESSAGES.safe.en;
      document.getElementById("messageInput").value = msg;
      checkMessageText(msg);
    });

    document.getElementById("checkMessageBtn").addEventListener("click", () => {
      checkMessageText(document.getElementById("messageInput").value);
    });

    // Safety Settings
    document.getElementById("editAccountBtn").addEventListener("click", () => {
      state.editingProfile = true;
      setAuthMode("register");
      applyTranslations();
      switchScreen("setup");
    });

    document.getElementById("saveFamilyWordBtn").addEventListener("click", async () => {
      const val = document.getElementById("familyWordInput").value.trim();
      if (!val) return;
      try {
        const bundle = await apiFetch("/api/profile", {
          method: "PUT",
          body: JSON.stringify({ familyWord: val })
        });
        applyBundle(bundle);
        applyTranslations();
        speak(`${t("familyWordRevealLabel")} ${state.familyWord}`);
      } catch (err) {
        speak(err.message);
      }
    });

    document.getElementById("capRangeInput").addEventListener("input", (e) => {
      state.dailyCap = Number(e.target.value);
      document.getElementById("capReadout").textContent = t("capLabel", {
        cap: state.dailyCap.toLocaleString("en-IN")
      });
    });

    document.getElementById("capRangeInput").addEventListener("change", async () => {
      try {
        const bundle = await apiFetch("/api/profile", {
          method: "PUT",
          body: JSON.stringify({ dailyCap: state.dailyCap })
        });
        applyBundle(bundle);
      } catch (_err) {
        // Ignore
      }
      speak(t("capLabel", { cap: state.dailyCap.toLocaleString("en-IN") }));
    });

    document.getElementById("addTrustedBtn").addEventListener("click", async () => {
      const name = document.getElementById("newTrustedNameInput").value.trim();
      if (!name) return;
      try {
        const bundle = await apiFetch("/api/trusted", {
          method: "POST",
          body: JSON.stringify({ name })
        });
        document.getElementById("newTrustedNameInput").value = "";
        applyBundle(bundle);
        applyTranslations();
        speak(`${name} ${t("trustedAddBtn")}`);
      } catch (err) {
        speak(err.message);
      }
    });

    document.getElementById("optInAlertToggle").addEventListener("change", (e) => {
      state.optInScamAlerts = e.target.checked;
      apiFetch("/api/profile", {
        method: "PUT",
        body: JSON.stringify({ optInScamAlerts: state.optInScamAlerts })
      }).catch(() => {});
    });
  }

  function captureIncomingRedirectParams() {
    try {
      const qs = new URLSearchParams(window.location.search || "");
      const qr = (qs.get("qr") || "").trim();
      const sms = (qs.get("sms") || qs.get("msg") || "").trim();
      const inspect = (qs.get("inspect") || qs.get("link") || "").trim();
      const text = sms || inspect;
      if (!qr && !text) return null;

      const payload = qr ? { kind: "qr", value: qr } : { kind: "sms", value: text };
      if (window.sessionStorage) {
        window.sessionStorage.setItem("surakshpay_pending_inspect", JSON.stringify(payload));
      }
      if (window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
      return payload;
    } catch (_err) {
      return null;
    }
  }

  function getPendingRedirectPayload() {
    try {
      const raw = window.sessionStorage && window.sessionStorage.getItem("surakshpay_pending_inspect");
      return raw ? JSON.parse(raw) : null;
    } catch (_err) {
      return null;
    }
  }

  async function processPendingRedirectInspection() {
    const pending = getPendingRedirectPayload();
    if (!pending || !pending.value) return false;
    try {
      if (window.sessionStorage) window.sessionStorage.removeItem("surakshpay_pending_inspect");
    } catch (_err) {
      // Ignore
    }
    if (pending.kind === "qr") {
      switchScreen("scan", { silent: true });
      document.getElementById("qrManualInput").value = pending.value;
      await processScannedQr(pending.value);
      return true;
    }
    switchScreen("checker", { silent: true });
    document.getElementById("messageInput").value = pending.value;
    await checkMessageText(pending.value);
    return true;
  }

  async function detectBackendMode() {
    if (window.location.protocol === "file:" || window.location.hostname.endsWith("github.io")) {
      useStaticFallback = true;
      return;
    }
    try {
      const res = await fetch("/api/health", { credentials: "include" });
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        useStaticFallback = true;
      }
    } catch (_err) {
      useStaticFallback = true;
    }
  }

  async function bootstrapApp() {
    await detectBackendMode();
    captureIncomingRedirectParams();
    bindAutoNarration();
    bindEvents();
    applyTranslations();

    try {
      const bundle = await apiFetch("/api/auth/me");
      applyBundle(bundle);
      applyTranslations();
      if (!(await processPendingRedirectInspection())) {
        switchScreen("home", { silent: true });
      }
    } catch (_err) {
      state.authenticated = false;
      const pending = getPendingRedirectPayload();
      if (pending && pending.value) {
        setAuthMode("login");
        switchScreen("setup", { silent: true });
        try {
          const check = await apiFetch(`/api/public/inspect?text=${encodeURIComponent(pending.value)}`);
          if (check.isScam) {
            showAuthError(
              `🚨 FRAUD LINK INTERCEPTED (${check.defangedLink || check.hits.join(", ")})! Log in now to block & send alert to Family & 1930.`
            );
          } else {
            showAuthSuccess("Incoming message ready to verify. Please log in to continue.");
          }
        } catch (_e) {
          showAuthError("Incoming link intercepted. Please log in to inspect safely.");
        }
      } else {
        setAuthMode("register");
        switchScreen("setup", { silent: true });
      }
    }
  }

  bootstrapApp();
})();

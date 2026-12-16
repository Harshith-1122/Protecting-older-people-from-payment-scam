# SurakshaPay — Older-People Payment Safety Prototype

**PALS Residential Students Workshop 2026 • Project 5 (IT & Digital)**

SurakshaPay is a senior-friendly UPI safety prototype built with **Python Flask**, **MySQL**, and a high-contrast multilingual web UI (**English, Hindi, Tamil, Kannada, Telugu**).

## Key Features
- **Authentication & Privacy**: Registration (with bank/UPI linking, family helper, and 1930 Cyber Cell details), Login, Logout, hashed PIN verification before payment (`POST /api/payments`), hidden balance by default (`₹•••••`), and strict opt-in consent for family fraud alerts.
- **Zero-Extra-Step Safe Payments**: Tapping a Trusted Payee skips extra warning modals and opens the Secret UPI PIN keypad directly.
- **Rule-Based Safety Engine**: Flags active phone calls, scam keywords (`KYC`, `OTP`, `refund`, `collect`, etc.), self-set daily limits for strangers, 5-second Calm Pause, and Secret Family Word voice-cloning shield.
- **Automatic SMS & Link Shield**: Tap any incoming SMS/link or open redirect links (`/demo-fraud-link`, `/check?link=...`) to automatically defang/block scam URLs and dispatch alerts directly to the saved Family Member and Cybersecurity Dept (`1930`).
- **Safe QR Scanner (`jsQR`)**: Live webcam QR detection, QR image upload, and fake refund QR blocking.
- **Asha Voice Employee & Scam Simulator**: Automatic spoken narration across screens, buttons, and inputs, plus 3 safe practice scenarios and live Balance & Payment History.

## Setup & Run
1. Copy `.env.example` to `.env` and set your MySQL credentials (`MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`).
2. Install dependencies:
   ```bash
   pip install -r requirements.txt
   ```
3. Run the Flask server (auto-creates the `surakshpay` MySQL database and tables from `schema.sql`):
   ```bash
   python app.py
   ```
4. Open `http://127.0.0.1:8765` in your browser.

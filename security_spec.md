# Football Analyst — Security Specification

## 1. Data Invariants
1. **Default-Deny Baseline:** Every Firestore path is denied unless explicitly allowed below.
2. **Owner Isolation & PII Protection:** `/users/{userId}` holds `email` (PII), `plan`, and `role`. Only the owner (`request.auth.uid == userId`) or a verified admin may `get` it. Only a verified admin may `list` `/users`.
3. **No Self-Privilege Escalation:** Regular users can only create their own profile with `plan == 'free'` and `role == 'user'`. Regular users can never update `plan`, `role`, `uid`, `email`, or `createdAt`.
4. **Master Gate Sync:** Every subcollection document under `/users/{userId}` (`settings`, `picks`, `slip`) verifies parent ownership (`ownerId == userId == request.auth.uid`) and existence of `/users/{userId}` for creates.
5. **Bounded Sizes & Strict Keys:** Every string, list, and numeric value has explicit bounds; `hasAll` + `hasOnly` prevents shadow fields on `create`, and `affectedKeys().hasOnly(...)` restricts every `update` action.
6. **Strict Server Timestamps:** `createdAt` and `updatedAt` must equal `request.time`.

## 2. Adversarial "Dirty Dozen" Payloads (All MUST Return PERMISSION_DENIED)
1. **Self-Upgrade to Pro on Create:** `POST /users/u1` with `{ uid: "u1", email: "a@b.com", displayName: "A", plan: "pro", role: "user", createdAt: NOW, updatedAt: NOW }`
2. **Self-Assign Admin Role on Create:** `POST /users/u1` with `{ ..., plan: "free", role: "admin" }`
3. **Self-Upgrade Plan on Update:** `PATCH /users/u1` with `{ plan: "pro", updatedAt: NOW }`
4. **Shadow Ghost Field Injection:** `POST /users/u1` with `{ ..., isVerified: true }`
5. **Cross-User PII Read:** User `u2` calls `GET /users/u1`
6. **Cross-User List Scraping:** User `u2` calls `LIST /users`
7. **Unverified Admin Email Spoof:** User with `email: "kardilla302@gmail.com"` and `email_verified: false` calls `LIST /users` or updates another user's `plan`
8. **Spoofed Owner ID on Pick Create:** User `u1` creates `/users/u1/picks/p1` with `{ ownerId: "u2", ... }`
9. **Oversized Slip Array DoS:** User `u1` writes `/users/u1/slip/current` with `legs` array of 31 items
10. **ID Poisoning:** User `u1` writes `/users/u1/picks/invalid!id$with<bad>chars` or a 200-char ID
11. **Timestamp Forgery:** User `u1` creates a pick with client-forged `createdAt: "2020-01-01T00:00:00Z"`
12. **Type Poisoning on Update:** User `u1` updates `/users/u1/picks/p1` with `{ odds: "not-a-number", updatedAt: NOW }` or invalid `result: "cheated"`

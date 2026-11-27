# End-to-End Encrypted Private Notes Protocol

## Overview
Internal agent notes on conversations are encrypted client-side in the browser using the Web Crypto API (`RSA-OAEP` + `AES-GCM-256`) before leaving the client. The Switchboard server stores and relays ciphertext and wrapped per-recipient keys, and never sees note plaintext or any agent's private key.

## Who Holds Which Key

1. **Agent Identity Keypair (`RSA-OAEP-2048`, SHA-256)**
   - Generated locally in each agent's browser (`crypto.subtle.generateKey`).
   - **Private key:** Held solely in the agent's browser `localStorage` (`sb_e2ee_keypair_<sub >`). Never transmitted to the server.
   - **Public key (`JWK`):** Uploaded by the browser to `POST /api/keys/public` scoped to the active workspace.
2. **Note Data Encryption Key (`AES-GCM-256` DEK)**
   - Generated ephemerally per note (`crypto.subtle.generateKey`) in the author's browser.
   - Encrypts the UTF-8 note text with a fresh random 96-bit `iv`.
   - Exported raw and encrypted ("wrapped") separately under each workspace member's RSA-OAEP public key (`GET /api/keys/public?workspace=<id>`), including the author's own public key.
   - Discarded from browser memory once wrapped.

## What the Server Stores

* **`agent_keys` collection (MongoDB):**
  * `workspace`: workspace id
  * `sub`: agent subject id
  * `publicKeyJwk`: RSA public key (`n`, `e` only — private key parameters `d`, `p`, `q` are rejected)
  * `updatedAt`: timestamp
* **`notes` collection (MongoDB):**
  * `workspace`: workspace id
  * `contact`: customer contact id
  * `authorSub`: authenticated `sub` of the note author
  * `iv`: base64-encoded 12-byte AES-GCM IV
  * `ciphertext`: base64-encoded AES-GCM ciphertext + 128-bit auth tag
  * `wrappedKeys`: map of `{ [agentSub]: base64(RSA-OAEP(DEK)) }`
  * `createdAt`: timestamp
* **WebSocket events (`note.created`):**
  * Carries only `workspace`, `contact`, `message_id` (note id), and `occurred_at` so connected browsers refresh encrypted notes; no plaintext is ever placed on Redis Pub/Sub.

## Three Attacks This Scheme Does NOT Stop

1. **Compromised Server / Rogue Public Key Injection (No PKI or Out-of-Band Verification):**
   Because the server acts as the public-key directory (`GET /api/keys/public`), a malicious server operator could inject an extra attacker-controlled public key into the returned list (or replace an agent's public key) so newly written notes also wrap the DEK for the attacker. Mitigating this requires key-transparency logs or out-of-band fingerprint verification ("safety numbers").
2. **Compromised Client / XSS / Malicious Browser Extension:**
   Private keys live in `localStorage` and decrypted notes are rendered in the DOM. Any XSS vulnerability or compromised browser extension running in the agent's origin can steal the private key or exfiltrate decrypted plaintext directly.
3. **Metadata & Traffic Analysis:**
   The server knows which agent (`authorSub`) posted a note on which conversation (`workspace`, `contact`), at what time (`createdAt`), how many recipients received wrapped keys, and the approximate byte length of the note (`ciphertext.length`).

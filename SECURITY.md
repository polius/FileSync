# Security

## Post-quantum claim

FileSync's **secure links** encrypt file contents, file metadata, and room messages end-to-end with **AES-256-GCM** under keys derived from a **hybrid X-Wing handshake (X25519 + ML-KEM-768)** and a **256-bit room key**. The room key travels only in the URL fragment (`#<key>`), which browsers do not send to any server. A peer or client that does not support the v2 protocol is refused; there is no classical-only fallback.

A link without the key shows as **Room ID only** in the UI. That session is still PQ-encrypted, but it is **unauthenticated**: it is not covered by the end-to-end claim, a malicious signaling server could intercept it, and the UI marks it **Room ID only** (unverified). Secure links are never silently downgraded to unverified links.

Room ID only is fine when you opened the link yourself or trust the sender. Use the full link when you don’t know who sent it.

All asymmetric key establishment for secure payload links is post-quantum. The symmetric primitives (AES-256, SHA-256, HKDF-SHA-256, HMAC-SHA-256) are quantum-resistant at these sizes; they are not “post-quantum” in the asymmetric sense.

## What is protected

- File contents and their SHA-256 verification on secure links.
- File names, folder paths, sizes, MIME types, and thumbnails on secure links.
- Room control on secure links: membership, names, file catalog, messages, deletes, and transfer coordination.
- The room password proof, which travels inside the encrypted control channel.

Links without a key are still encrypted against passive recording, but they are not authenticated.

## What is not protected

- **Signaling metadata.** The signaling server sees peer IP addresses, SDP, ICE candidates, the room id, and connection timing. It does not see the room key, file contents, file names, or messages.
- **Keyless links are not end-to-end authenticated.** Without the key, an active signaling server or man in the middle can run separate X-Wing handshakes and read the session. The UI labels this **Room ID only** and explains that the host is not confirmed.
- **Room membership.** Anyone with the full secure link is in the room. Peer authentication is room-level, not identity-level.
- **The host can read room messages.** The host relays chat and stores the recent history in memory for new joiners. This is not a host-blind group chat.
- **Endpoint compromise.** A compromised browser, extension, operating system, or served JavaScript can read plaintext before encryption and after decryption.
- **The optional room password.** It remains an access check, not a key-derivation factor.
- **Web delivery.** The web app is served over TLS. The TLS key exchange, certificate signature, and the integrity of the served JavaScript are deployment and supply-chain properties, separate from the payload encryption.

## Construction

### Link handshake

Each `PeerLink` performs one X-Wing handshake over its control data channel:

```text
initiator -> responder  {t:'fsc-link-hello',  v:2, n, pk}   // 1216-byte public key
responder -> initiator  {t:'fsc-link-accept', v:2, n, ct}   // 1120-byte ciphertext
initiator -> responder  {t:'fsc-link-confirm', tag}
responder -> initiator  {t:'fsc-link-confirm', tag}
```

The transcript binds the initiator id, responder id, per-link id, both nonces, the public key, and the ciphertext. HKDF-SHA-256 mixes the X-Wing shared secret with the 256-bit room key. The confirmation tags are HMAC-SHA-256 under a separate confirmation key. A missing or wrong tag closes the link; it never retries with a weaker mode.

### Sealed frames

Control and transfer channels use one frame format:

```text
"FSC1" | u8 type | u32 seq | u64 pos | u32 len | AES-256-GCM(payload)
```

- The 21-byte header is authenticated as AAD.
- The nonce is `0^32 || u64be(seq)`.
- Each direction has its own key and a strict sequence counter.
- Control messages use type `10`; file frames use header, chunk, end, ack, done, abort, and cancel types.
- Every transfer derives separate sender→receiver and receiver→sender keys from the link key and the transfer id.

A plaintext control message after the handshake, a bad tag, an unexpected sequence number, or a chunk at the wrong offset closes the link or aborts the transfer as `insecure-peer`.

### Cutover

- The signaling server requires `register.v == 2` and rejects older clients.
- Secure links contain a 43-character base64url key (32 bytes). A link without it shows as **Room ID only**; the Room ID only pill opens a concise explainer.
- Secure peers never silently downgrade to unverified mode; a secure offer without a valid MAC fails.
- The generated post-quantum bundle is pinned and committed under `web/js/vendors/pq.js`.

## Cryptographic dependencies

- `@noble/post-quantum` 0.8.0: ML-KEM-768 (FIPS 203) and the X-Wing-style hybrid KEM.
- `@noble/ciphers` 2.5.0: AES-256-GCM.
- `@noble/hashes` 2.5.0: HKDF, SHA-256, HMAC.
- `@noble/curves` 2.5.0 (transitive): X25519.

X-Wing is an IETF draft hybrid construction. ML-KEM-768 is the standardized post-quantum component. The combination follows the published X-Wing combiner; FileSync does not define a custom public-key algorithm.

## Reporting

Please report suspected vulnerabilities privately through GitHub’s security advisory feature for the repository.

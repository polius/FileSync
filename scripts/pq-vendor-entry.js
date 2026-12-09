// Entry point for the committed post-quantum vendor bundle.
//
// FileSync serves unbundled ES modules, so the noble packages are bundled once into
// web/js/vendors/pq.js and imported from there by web/js/app/pq.js. Rebuild with
// `npm run build:vendor` after changing the pinned versions.

export { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js';
export { gcm } from '@noble/ciphers/aes.js';
export { extract, expand } from '@noble/hashes/hkdf.js';
export { sha256 } from '@noble/hashes/sha2.js';
export { hmac } from '@noble/hashes/hmac.js';

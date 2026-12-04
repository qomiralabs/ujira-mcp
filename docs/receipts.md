# Checking a UJIRA receipt

Every receipt UJIRA issues can be checked by someone outside UJIRA, with no account and no access to our database: the principal, the recipient, or an auditor. That includes receipts of payouts that never paid, such as one the mandate blocked because the recipient was not on the allowlist, the amount was over a cap, or the mandate was paused. Those name no transaction, so there is nothing on chain to match them against. What stands behind them is their seal.

A check says that the receipt is exactly what UJIRA declared when it issued it, which key declared it, and by when it existed. It does not say the decision on the payout was right.

## What a project hands out

`GET /v1/receipts/{id}/proof`, with an API key holding `payouts:read` or a session, answers:

- `document`: the receipt as it is hashed, in the format `ujira.receipt.v1`. It holds destinations in full, so hand it only to someone who may see them.
- `seal`: the SHA-256 of that document as it was at issue, its signature, and the batch it was published in. Null for a receipt issued before receipts were sealed; such a receipt, if paid, is still checked against its transaction by `GET /v1/receipts/{id}/verify`.

The receipt keys are public: `GET /v1/receipts/keys` lists each key's id, which is the Stellar account that publishes, and its raw Ed25519 public key in hex.

## Checking it

`POST /v1/receipts/check` with `{ "document": ..., "seal": ... }` runs every step below for anyone, with no credential. To check without trusting UJIRA at all, do them yourself:

1. **The document.** Encode it as canonical JSON: object keys sorted by UTF-16 code unit, no whitespace, strings escaped as `JSON.stringify` escapes them, integers only. Take the SHA-256 of its UTF-8 bytes, in lower case hex. It must equal `seal.documentSha256`.
2. **The signature.** `seal.signature` is base64 of an Ed25519 signature, by the key named in `seal.signer`, over the UTF-8 bytes of `ujira.receipt.seal.v1:` followed by `seal.documentSha256`. The key must be one UJIRA lists. A receipt sealed before a receipt key was set has no signature; its batch stands behind it instead.
3. **The batch.** Hash the document hash as a leaf: SHA-256 of the byte `0x00` then the 32 bytes of the hash. Then for each step of `seal.batch.proof`, in order: a step is `L` or `R`, the side the sibling is on, then the sibling's hex; the next hash is SHA-256 of the byte `0x01`, then the left hash, then the right. The last hash must equal `seal.batch.root`.
4. **The root signature.** `seal.batch.signature` is an Ed25519 signature by `seal.batch.signer` over the UTF-8 bytes of `ujira.receipt.root.v1:` followed by `seal.batch.root`.
5. **The publication.** Look up `seal.batch.publication.txHash` on any Stellar explorer or Horizon server for the network named. The transaction must have succeeded, its source account must be a UJIRA receipt key, and its memo must be of type hash holding the root's 32 bytes. Its ledger close time is when the receipt is known to have existed by.

The answer of `POST /v1/receipts/check` names each step: `document`, `signature`, `inclusion` (step 3), `rootSignature` and `publication`, each `ok`, `failed` or `absent`, and `publication` may be `unchecked` on a network the server does not serve. `valid` is true when the document is the one sealed, a receipt key stands behind it through its own signature or its batch's, and no step failed.

## When things reach the chain

A receipt is sealed in the transaction that issues it. The worker's hourly seal sweep gathers each project's new seals into batches of up to 4096, signs each root and publishes it, so a receipt is on chain within about an hour of issue. A publication that fails is tried again on later runs, up to 48 times; a batch that never makes it still has its signatures.

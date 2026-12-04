# ADR 0007: forwarding accounts for deposits from exchanges

- Status: accepted
- Date: 2026-12-04
- Scope: the chain adapter, the worker's scheduled tasks, `/v1/forwarding-account` and the mandate page in the console
- Issue: #101

## 1. Problem

A mandate is a Soroban contract, and its address starts with C. Exchanges and most on-ramps can only withdraw to an account address, which starts with G, and many cannot attach a memo reliably. A principal who holds USDC on an exchange has no way to fund a mandate without first withdrawing to a wallet of their own and sending again. We want a plain account address they can withdraw to, from which the deposit lands in their mandate, without UJIRA ever being able to spend what is in it.

## 2. Options

### 2.1 Who controls the account

| Option                                                                                                  | For                                                                                                                       | Against                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A. UJIRA holds the account key and forwards automatically                                               | No signature per deposit                                                                                                  | Custody: a classic signer cannot be limited by destination, so UJIRA could send the funds anywhere. Ruled out.                                    |
| B. UJIRA holds a low weight signer beside the owner                                                     | Automatic for small amounts                                                                                               | Still custody of whatever that weight can move                                                                                                    |
| C. The owner's wallet is the only signer; each forward is a transfer the owner signs, fee paid by UJIRA | No key UJIRA holds can move the funds, which anyone can check on chain; the console already signs with the owner's wallet | One signature per deposit                                                                                                                         |
| D. A new forwarding contract with an allowance only it can use                                          | Automatic and destination bound                                                                                           | A new contract to write, audit and deploy before mainnet; an exchange still cannot pay a contract, so the account in front of it is needed anyway |

### 2.2 How the account is made

| Option                                                                                                                                                                   | For                                                                       | Against                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| A. The owner's wallet generates the account key                                                                                                                          | UJIRA never sees any key                                                  | Freighter and Albedo do not make a second key on request; the owner would have to store a seed |
| B. UJIRA generates a one off key that signs only the opening transaction, which names the owner as the only signer and sets the key's own weight to zero, all or nothing | Works with any wallet; the key never has weight over funds, in any ledger | The key exists in memory for the moment it signs                                               |

### 2.3 How deposits are found

| Option                                                                                    | For                                     | Against                                                                                    |
| ----------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------ |
| A. A long lived Horizon stream per account                                                | Lowest latency                          | One open connection per account, reconnect logic per process, and work lost across deploys |
| B. The worker polls Horizon's payments for each account every minute from a stored cursor | Restartable, one place, bounded per run | Up to a minute of delay; one request per account per minute                                |

## 3. Decision

2.1 C, 2.2 B, 2.3 B. One forwarding account per project and network, forwarding into one mandate.

- Opening: the worker builds one transaction with the fee sponsor as source: begin sponsoring, create the account with no balance, trust the mandate asset, add the mandate owner's wallet as a signer at weight 1 with thresholds 1, end sponsoring, set the account key's weight to 0. It is signed by the sponsor and the one off key, which is then dropped. The sponsor pays every reserve, so the owner needs no XLM. The account is read back from Horizon and offered only if no key but the owner's has weight and the trustline exists; any other shape is recorded failed and logged as an error.
- Deposits: every payment into the account is one row, unique on the network and the chain's payment id across every tenant. USDC at or above the minimum is ready; any other asset, and USDC below the minimum, is held. Held funds stay in the account, which the owner controls; UJIRA neither refunds nor moves them, because a refund to an exchange's pooled account without its memo would lose the money.
- Forwarding: the owner signs a transaction whose source is the forwarding account and whose one operation is the asset contract's `transfer(forwarding account, mandate, amount)`. The adapter checks the prepared and the signed envelope against exactly that shape, with a contract address as the destination, checks the owner's signature, and sends it inside a fee bump the sponsor pays, charged to the same daily caps as every other sponsored transaction.
- Exactly once: the deposit moves to submitted with the fee bump's hash before anything is sent; a second submit finds it no longer ready and sends nothing. A forward hash names one deposit. A forward refused before it was applied, or shown by the chain not to have landed once its time bound is past, frees the deposit again; one that failed on chain ends it.

## 4. Interfaces

- `ForwardingChain` in the chain adapter: `openForwardingAccount`, `forwardingAccount`, `incomingPayments`, `prepareForward`, `submitForward`, `transaction`. Only the Stellar adapter knows the operations, Horizon and the asset contract.
- Tables `ujira.forwarding_accounts` and `ujira.forwarding_deposits`, expand only, no new role; the sweep finds accounts through `ujira.forwarding_targets(limit)`, owned by the reconcile role, which answers ids only.
- Routes: `GET` and `POST /v1/forwarding-account`, `GET /v1/forwarding-account/deposits`, `POST /v1/forwarding-account/deposits/{id}/prepare`, `POST /v1/forwarding-account/deposits/{id}/submit` (Idempotency-Key). New codes `FORWARDING_NOT_ACTIVE` and `DEPOSIT_NOT_READY`, both 409.
- Worker task `forwarding.sweep`, every minute, one attempt per tick.
- Settings: `UJIRA_FORWARDING` (`on` or `off`, default off) and `UJIRA_FORWARDING_MIN_AMOUNT` (minor units, default 10000000, one USDC). On needs the fee sponsor key in the worker.

## 5. Failure modes

| Failure                                  | Behaviour                                                                                                                                                                                                       |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Crash after the opening was sent         | The row holds the address and hash; the next tick looks the hash up and checks the account, or reopens with a new key once the transaction can no longer land                                                   |
| Opening keeps failing                    | After five recorded attempts the account is failed and `forwarding_dead_letter` is logged                                                                                                                       |
| The account read back has another signer | Never offered; `forwarding_account_faulty` is logged with the faults                                                                                                                                            |
| Horizon down                             | The tick logs `forwarding_chain_failed` and the next one carries on from the stored cursor                                                                                                                      |
| The same payments read twice             | The unique key drops the repeat                                                                                                                                                                                 |
| Submit answer lost                       | The deposit stays submitted; the sweep settles it from the chain, frees it once it cannot land, and leaves one it cannot prove either way after twelve hours for a person, with `forwarding_forward_unprovable` |
| The owner moves the funds out themselves | The forward fails on chain and the deposit ends failed; nothing else moves                                                                                                                                      |
| Dust payments                            | Held below the minimum, so they cost the sponsor nothing                                                                                                                                                        |

## 6. Test strategy

Unit tests for the opening transaction and its check, the read back judgement, Horizon parsing and the forward shape check, including a forward to an account, another amount, another contract and an extra operation; the adapter against a network in memory; the service and the sweep against tables in memory with the same rules: forward once, a replayed payment, wrong asset, below the minimum, lost answers, another tenant, and that nothing is ever sent anywhere but the project's own mandate. Database tests for the cross tenant matrix, scope all, the unique keys and the guards. Route tests with real sign in and keys. A console test for the panel.

## 7. Rollout and rollback

Off by default. Turning it on is a decision about the fee sponsor's balance: each open account holds about two XLM of reserves for as long as it exists. Rollback is `UJIRA_FORWARDING=off`: the routes go and the sweep stops; open accounts stay the owners', who can move anything in them from their wallet.

## 8. Evidence

| Claim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Kind                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A transaction from an account is valid when its signatures meet the account's thresholds, whichever of its signers made them, so the owner's key signs for the forwarding account                                                                                                                                                                                                                                                                                                                                                                                                                           | referenced, Stellar documentation                |
| Operations in a transaction are checked against the account as it stands before each one, so the account key must lose its weight last                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | referenced, Stellar protocol                     |
| A sponsored account may hold a zero balance and still send, its fees paid by a fee bump                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | referenced, CAP-33 and CAP-15                    |
| On testnet, the opening transaction left the owner at weight 1 as the only signer, the account key at weight 0, thresholds 1 and the trustline; a payment with a text memo was read as one deposit; the owner signed forward went out in a sponsored fee bump and left the account at zero of the asset and zero XLM (opening `9d6ffde2dc7a2287a293200ca1c22c3ee1b7b4eac469c330e3f3d45fdee34269`, deposit `6613172829103ad6e017a383a1ecfb79cb4c8012e5d6e092e902701791370411`, forward `e5193246911cf545b712c198e14be0f621a0af31001431a47bc4c6ab4d221c6c`, 2026-12-04, with a test asset and throwaway keys) | measured                                         |
| One Horizon request per account per minute is within Horizon's limits for the accounts we expect at launch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | assumed; a ledger wide scan replaces it at scale |

## 9. Why the other options lost

UJIRA holding any signer is custody. A forwarding contract needs a contract audit before mainnet and still needs an account in front of it. A wallet made key does not work with the wallets principals use. A stream per account is fragile across deploys for no gain a principal would notice.

## 10. Consequences and the signal to revisit

A principal signs once per deposit. If principals ask for automatic forwarding, revisit with a destination bound contract allowance (2.1 D) after the contract audit. If accounts grow past a few thousand, replace per account polling with one ledger wide scan of payments in the asset.

// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Qomira Labs

// Portuguese, written to read naturally in Brazil, Mozambique and Angola:
// the recipient addressed as "você", no regional slang. Same house style as
// en.ts. Awaiting native speaker review before release, which should settle
// the European and African spellings.
//
// Not reviewed by a native speaker yet, so the widget does not offer it.
// Where the English changed when the widget moved to the wallet method
// only, the string is null again, with the new English above it.

import type { Draft } from '../catalogue.js';

export const pt: Draft = {
  'widget.label': 'Prepare-se para receber pagamentos',
  'widget.progress': 'Passo {step} de {total}',
  'widget.back': 'Voltar',
  'widget.back.name': 'Voltar para {step}',
  // Saving your address
  'widget.busy': null,
  'widget.loading': 'Preparando tudo',
  'widget.loadFailed':
    'Não conseguimos conectar. Verifique sua conexão com a internet e tente de novo.',
  'widget.retry': 'Tentar de novo',
  'widget.saveFailed': 'Não conseguimos salvar. Tente de novo em instantes.',
  // Too many requests just now. Try again in {seconds} seconds.
  'widget.rateLimited': null,
  // Too many requests just now. Try again in 1 second.
  'widget.rateLimited.one': null,
  'widget.expired': 'Este link de configuração expirou. Peça um novo a quem paga você.',
  // This setup link is not complete. Ask the people paying you for a new one.
  'widget.notReady': null,
  // Wallet payouts are not open for you yet. Ask the people paying you.
  'widget.closed': null,
  // If you ask for help, quote this reference:
  'widget.reference': null,
  // your wallet
  'step.wallet.short': null,
  // your address
  'step.address.short': null,
  // Which wallet do you use?
  'wallet.heading': null,
  // Payouts arrive as USDC to your Stellar wallet.
  'wallet.hint': null,
  // Freighter
  'wallet.freighter.name': null,
  // The browser extension. Connect it with one press.
  'wallet.freighter.line': null,
  // Albedo
  'wallet.albedo.name': null,
  // Works in a browser window, with nothing to install.
  'wallet.albedo.line': null,
  // Another wallet
  'wallet.other.name': null,
  // Paste your address, then sign a short message in your wallet app.
  'wallet.other.line': null,
  // Continue
  'wallet.action': null,
  // Choose the wallet you use.
  'wallet.missing': null,
  // Connect Freighter
  'connect.heading': null,
  // Freighter shares your wallet address with this page. It cannot move any money.
  'connect.hint': null,
  // Connect Freighter
  'connect.action': null,
  // Waiting for Freighter
  'connect.busy': null,
  // Freighter is not installed in this browser. Install it, or go back and choose another wallet.
  'connect.missing': null,
  // Freighter did not share an address. Open Freighter, unlock it, then try again.
  'connect.declined': null,
  // Connect Albedo
  'connect.albedo.heading': null,
  // Albedo opens in a new window and shares your wallet address with this page. It cannot move any money.
  'connect.albedo.hint': null,
  // Connect Albedo
  'connect.albedo.action': null,
  // Waiting for Albedo
  'connect.albedo.busy': null,
  // Albedo did not share an address. Let its window open, choose your account, then try again.
  'connect.albedo.declined': null,
  // Your browser blocked the Albedo window. Allow pop-ups for {site}, then try again, or go back and choose another wallet.
  'connect.albedo.blocked': null,
  // The Albedo window closed before it finished. Try again, or go back and choose another wallet. If it keeps closing, allow pop-ups for {site}.
  'connect.albedo.closed': null,
  // Where should your payouts arrive?
  'destination.wallet.heading': null,
  // Your wallet address
  'destination.wallet.label': null,
  // Copy it from your wallet app. It starts with G and has 56 characters.
  'destination.wallet.hint': null,
  'destination.wallet.action': 'Salvar meu endereço',
  'destination.wallet.missing': 'Cole o endereço da sua carteira.',
  'destination.wallet.invalid': 'Esse endereço não está certo. Copie de novo da sua carteira.',
  // Use the address of your wallet itself, the one that starts with G. Payouts cannot go to an address that starts with M or C.
  'destination.wallet.notAccount': null,
  'destination.wallet.unpayable':
    'Não é possível enviar pagamentos para este endereço. Use o endereço da sua própria carteira.',
  // This address cannot receive payouts. Check it, or use another wallet.
  'destination.refused': null,
  // This address needs a memo, and payouts cannot carry one. Use the address of your own wallet instead.
  'destination.needsMemo': null,
  'prove.heading': 'Confirme que esta carteira é sua',
  'prove.hint': 'Sua carteira assina uma mensagem curta. Isso não move dinheiro e não custa nada.',
  // Wallet address
  'prove.address': null,
  'prove.action': 'Assinar com minha carteira',
  // Sign with Freighter
  'prove.freighter.action': null,
  // Sign with Albedo
  'prove.albedo.action': null,
  // Albedo signed with a different account. Choose the account you saved, then try again.
  'prove.albedo.otherAccount': null,
  // Albedo did not send back a signature we can use. Try again.
  'prove.albedo.unusable': null,
  // Your browser blocked the Albedo window. Allow pop-ups for {site}, then try again.
  'prove.albedo.blocked': null,
  // The Albedo window closed before it finished. Try again. If it keeps closing, allow pop-ups for {site}.
  'prove.albedo.closed': null,
  'prove.busy': 'Aguardando sua carteira',
  // In your wallet app, choose to sign a message and paste in the text below. Then paste the signature it shows you.
  'prove.manual.hint': null,
  'prove.message.label': 'Mensagem para assinar',
  'prove.copy': 'Copiar',
  'prove.copy.name': 'Copiar a mensagem para assinar',
  'prove.copied': 'Copiado',
  'prove.signature.label': 'Assinatura da sua carteira',
  'prove.signature.hint': 'Cole exatamente como a sua carteira mostra.',
  'prove.signature.missing': 'Cole a assinatura que sua carteira deu.',
  'prove.manual.action': 'Confirmar minha carteira',
  'prove.declined': 'Sua carteira não assinou. Tente de novo quando estiver pronto.',
  'prove.invalid':
    'Essa assinatura não corresponde a este endereço. Assine a mensagem de novo com a carteira deste endereço.',
  'prove.expired': 'A mensagem expirou antes de ser assinada. Assine esta nova.',
  // Your address is saved. We could not get the message for your wallet to sign. Try again in a moment.
  'prove.unavailable': null,
  // This wallet is not active yet. Most wallet apps activate it with your first deposit. Activate it, then try again.
  'receive.accountNotFound': null,
  // Your wallet is not ready for this payout yet. In your wallet app, add the currency you are paid in, then try again.
  'receive.noTrustline': null,
  // This key cannot sign for this wallet. Sign the message with the key of the address you entered.
  'receive.signerNotAuthorized': null,
  'done.heading': 'Está tudo pronto.',
  // Payouts reach you as USDC to your Stellar wallet. Every payout comes with a receipt you can keep.
  'done.body': null,
  'footer.byline': 'Payouts by UJIRA',
};

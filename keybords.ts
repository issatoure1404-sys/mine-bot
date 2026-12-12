import { InlineKeyboard } from 'grammy';
import { COUNTRIES, OPERATOR_LABEL, type Country, type Operator } from '../lib/payment.js';

/** Tous les écrans restent en boutons inline : aucun clavier Telegram permanent. */
export function mainKeyboard(admin = false) {
  const keyboard = new InlineKeyboard()
    .text('💣 Obtenir un signal', 'get_signal').row()
    .text('🔓 Activer mon bot', 'activate').row()
    .text('🔗 Lier le simulateur', 'create_link').row()
    .text('👤 Mon compte', 'profile').row()
    .text('📖 Aide', 'help');
  if (admin) keyboard.row().text('🛠 Administration', 'admin_panel');
  return keyboard;
}

export function activationRequiredKeyboard() {
  return new InlineKeyboard().text('🔓 Activer mon bot', 'activate').row().text('🏠 Menu principal', 'home');
}

export function paymentKeyboard(admin = false) {
  const keyboard = new InlineKeyboard().text('💳 Continuer vers le paiement', 'pay_real').row();
  if (admin) keyboard.text('🧪 Tester paiement réussi', 'pay_test_success').row().text('🧪 Tester paiement échoué', 'pay_test_fail').row();
  return keyboard.text('↩️ Retour au menu', 'home');
}

export function countryKeyboard() {
  const keyboard = new InlineKeyboard();
  for (let i = 0; i < COUNTRIES.length; i += 2) {
    const first = COUNTRIES[i];
    const second = COUNTRIES[i + 1];
    keyboard.text(first.name, `pay_country:${first.code}`);
    if (second) keyboard.text(second.name, `pay_country:${second.code}`);
    keyboard.row();
  }
  return keyboard.text('↩️ Annuler', 'cancel_flow');
}

export function operatorKeyboard(country: Country) {
  const keyboard = new InlineKeyboard();
  for (const operator of country.operators as Operator[]) keyboard.text(OPERATOR_LABEL[operator], `pay_operator:${country.code}:${operator}`).row();
  return keyboard.text('↩️ Changer de pays', 'pay_real').row().text('❌ Annuler', 'cancel_flow');
}

export function cancelKeyboard() {
  return new InlineKeyboard().text('❌ Annuler', 'cancel_flow').row().text('🏠 Menu principal', 'home');
}

export function verifyKeyboard(reference: string) {
  return new InlineKeyboard().text('🔎 J’ai payé – vérifier', `pay_verify:${reference}`).row().text('❌ Annuler', 'cancel_flow').text('🏠 Menu', 'home');
}

/** Le lien fournisseur n'est jamais affiché en clair dans le chat : il est uniquement associé à un bouton Telegram. */
export function wavePaymentKeyboard(reference: string, url: string, phone: string) {
  const compactPhone = phone.length > 18 ? `${phone.slice(0, 15)}…` : phone;
  return new InlineKeyboard()
    .url(`🌊 Payer par Wave (${compactPhone})`, url).row()
    .text('✅ J’ai payé – vérifier', `pay_verify:${reference}`).row()
    .text('❌ Annuler', 'cancel_flow').text('🏠 Menu', 'home');
}

export function providerPaymentKeyboard(reference: string, url: string) {
  return new InlineKeyboard().url('💳 Continuer le paiement', url).row()
    .text('✅ J’ai payé – vérifier', `pay_verify:${reference}`).row()
    .text('❌ Annuler', 'cancel_flow').text('🏠 Menu', 'home');
}

export function backHomeKeyboard() { return new InlineKeyboard().text('🏠 Menu principal', 'home'); }

export function adminKeyboard() {
  return new InlineKeyboard()
    .text('📊 Statistiques générales', 'admin_stats').row()
    .text('👥 Tous les utilisateurs', 'admin_users:0').row()
    .text('💳 Historique des paiements', 'admin_payments:0').row()
    .text('🧪 Tester un paiement réussi', 'pay_test_success').row()
    .text('🧪 Tester un paiement échoué', 'pay_test_fail').row()
    .text('🔓 Parcours d’activation', 'activate').row()
    .text('🏠 Menu principal', 'home');
}

export function adminPaginationKeyboard(page: number, totalPages: number, kind: 'users' | 'payments') {
  const keyboard = new InlineKeyboard();
  if (page > 0) keyboard.text('⬅️ Précédent', `admin_${kind}:${page - 1}`);
  if (page + 1 < totalPages) keyboard.text('Suivant ➡️', `admin_${kind}:${page + 1}`);
  keyboard.row().text('↩️ Administration', 'admin_panel').text('🏠 Menu', 'home');
  return keyboard;
}

export function adminUserKeyboard(telegramId: string, page: number) {
  return new InlineKeyboard().text('💳 Paiements de cet utilisateur', `admin_user_payments:${telegramId}`).row()
    .text('⬅️ Retour à la liste', `admin_users:${page}`).row()
    .text('↩️ Administration', 'admin_panel');
}

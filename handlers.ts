import { Bot, InlineKeyboard } from 'grammy';
import { randomUUID, randomInt } from 'node:crypto';
import { config, isAdmin, isSebpayConfigured } from '../lib/config.js';
import { supabase } from '../lib/supabase.js';
import {
  sebpay, getCountry, isPlausiblePhone, normalizeMsisdn, hasForeignCountryCode,
  checkPhoneOperator, OPERATOR_LABEL, type CountryCode, type Operator,
} from '../lib/payment.js';
import {
  mainKeyboard, paymentKeyboard, countryKeyboard, operatorKeyboard, verifyKeyboard,
  cancelKeyboard, backHomeKeyboard, adminKeyboard, activationRequiredKeyboard,
  wavePaymentKeyboard, providerPaymentKeyboard, adminPaginationKeyboard, adminUserKeyboard,
} from './keyboards.js';

const WELCOME = `Bienvenue sur MINES VIRTUAL 💣\n\nObtiens les signaux de ton simulateur directement ici sur Telegram.`;
const PAGE_SIZE = 10;

type PaymentStep =
  | { kind: 'phone'; countryCode: CountryCode; operator: Operator; reference: string }
  | { kind: 'otp'; countryCode: CountryCode; operator: Operator; reference: string; phone: string };

const paymentSteps = new Map<number, PaymentStep>();

async function upsertTelegramUser(ctx: any) {
  const from = ctx.from;
  if (!from) return;

  const { error } = await supabase.from('bot_users').upsert({
    telegram_id: String(from.id),
    username: from.username ?? null,
    first_name: from.first_name ?? null,
    last_name: from.last_name ?? null,
    last_seen_at: new Date().toISOString(),
  }, { onConflict: 'telegram_id' });

  if (error) throw error;
}

async function hasActivatedAccess(telegramId: number): Promise<boolean> {
  if (isAdmin(telegramId)) return true;

  const { data, error } = await supabase.from('bot_users')
    .select('is_activated')
    .eq('telegram_id', String(telegramId))
    .maybeSingle();

  if (error) throw error;
  return Boolean(data?.is_activated);
}

async function requireActivated(ctx: any, feature: string): Promise<boolean> {
  if (isAdmin(ctx.from.id)) return true;

  try {
    if (await hasActivatedAccess(ctx.from.id)) return true;
  } catch (error) {
    console.error(`Access check (${feature}):`, error);
    await ctx.reply(
      'Impossible de vérifier ton activation pour le moment. Réessaie dans quelques instants.',
      { reply_markup: backHomeKeyboard() },
    );
    return false;
  }

  await ctx.reply(
    `🔒 Active ton bot d’abord pour ${feature}.\n\nL’activation donne accès aux signaux et à la liaison du simulateur.`,
    { reply_markup: activationRequiredKeyboard() },
  );

  return false;
}

async function savePayment(input: {
  telegramId: number;
  reference: string;
  status: 'pending' | 'paid' | 'rejected';
  mode: 'live' | 'test';
  operator?: Operator | null;
  phone?: string | null;
  providerTxId?: string | null;
  payload?: unknown;
}) {
  const { error } = await supabase.from('bot_payments').upsert({
    telegram_id: String(input.telegramId),
    external_reference: input.reference,
    amount_xof: config.activationAmount,
    status: input.status,
    payment_mode: input.mode,
    operator: input.operator ?? null,
    phone: input.phone ?? null,
    provider_tx_id: input.providerTxId ?? null,
    provider_payload: input.payload ?? null,
    ...(input.status === 'paid' ? { paid_at: new Date().toISOString() } : {}),
  }, { onConflict: 'external_reference' });

  if (error) throw error;
}

async function setActivated(telegramId: number) {
  const { error } = await supabase.from('bot_users')
    .update({
      is_activated: true,
      activated_at: new Date().toISOString(),
    })
    .eq('telegram_id', String(telegramId));

  if (error) throw error;
}

function paymentPendingMessage(operator: Operator) {
  if (operator === 'wave') {
    return '🌊 Termine le paiement dans Wave avec le bouton ci-dessous. Après validation, reviens ici et appuie sur « J’ai payé – vérifier ».';
  }

  return '📲 Une demande de paiement a été envoyée sur ton téléphone. Valide-la dans la notification Mobile Money, puis appuie sur « J’ai payé – vérifier ».';
}

async function verifyPayment(ctx: any, reference: string) {
  const { data: payment, error } = await supabase.from('bot_payments')
    .select('*')
    .eq('external_reference', reference)
    .eq('telegram_id', String(ctx.from.id))
    .maybeSingle();

  if (error || !payment) {
    await ctx.reply('Demande de paiement introuvable.');
    return;
  }

  if (payment.status === 'paid') {
    await setActivated(ctx.from.id);
    await ctx.reply(
      '✅ Paiement confirmé. Ton bot est maintenant activé !',
      { reply_markup: mainKeyboard(isAdmin(ctx.from.id)) },
    );
    return;
  }

  if (payment.payment_mode === 'test') {
    await ctx.reply(
      `🧪 Paiement de test : ${payment.status === 'rejected' ? 'échec simulé' : 'en attente'}. Aucun argent réel n’a été débité.`,
      { reply_markup: mainKeyboard(isAdmin(ctx.from.id)) },
    );
    return;
  }

  const status = await sebpay.checkStatus(reference);

  if (status === 'paid') {
    const { error: updateError } = await supabase.from('bot_payments')
      .update({
        status: 'paid',
        paid_at: new Date().toISOString(),
      })
      .eq('external_reference', reference);

    if (updateError) throw updateError;

    await setActivated(ctx.from.id);

    await ctx.reply(
      '🎉 Paiement confirmé ! Ton bot MINES VIRTUAL est activé. Tu peux maintenant lier ton simulateur et obtenir tes signaux.',
      { reply_markup: mainKeyboard(isAdmin(ctx.from.id)) },
    );
  } else if (status === 'rejected') {
    await supabase.from('bot_payments')
      .update({ status: 'rejected' })
      .eq('external_reference', reference);

    await ctx.reply(
      '❌ Le paiement a échoué ou a expiré. Tu peux recommencer.',
      { reply_markup: paymentKeyboard(isAdmin(ctx.from.id)) },
    );
  } else {
    const payload = payment.provider_payload && typeof payment.provider_payload === 'object'
      ? payment.provider_payload as Record<string, unknown>
      : {};

    const providerUrl = typeof payload.provider_link === 'string'
      ? payload.provider_link
      : null;

    const operator = payment.operator as Operator | null;
    const phone = typeof payment.phone === 'string' ? payment.phone : '';

    if (providerUrl && operator === 'wave') {
      await ctx.reply(
        '⏳ Le paiement n’est pas encore confirmé. Termine-le dans Wave, puis vérifie à nouveau.',
        { reply_markup: wavePaymentKeyboard(reference, providerUrl, `+${phone}`) },
      );
    } else {
      await ctx.reply(
        '⏳ Le paiement est toujours en attente. Valide la demande sur ton téléphone, puis vérifie à nouveau.',
        { reply_markup: verifyKeyboard(reference) },
      );
    }
  }
}

async function createLink(ctx: any) {
  if (!(await requireActivated(ctx, 'lier le simulateur'))) return;

  try {
    await upsertTelegramUser(ctx);

    const token = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    const expires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const { error } = await supabase.from('bot_links').upsert({
      telegram_id: String(ctx.from.id),
      token,
      expires_at: expires,
      created_at: new Date().toISOString(),
    }, { onConflict: 'telegram_id' });

    if (error) throw error;

    await ctx.reply(
      `🔗 LIAISON DU SIMULATEUR\n\n1️⃣ Ouvre le simulateur MINES VIRTUAL dans ton navigateur.\n2️⃣ Dans la fenêtre de liaison, colle ce code :\n\n${token}\n\nCe code est personnel. Ne le partage pas. Il expire dans 30 jours.`,
      { reply_markup: backHomeKeyboard() },
    );
  } catch (error) {
    console.error('Link error:', error);
    await ctx.reply(
      'Impossible de créer le code de liaison. Réessaie dans quelques instants.',
      { reply_markup: backHomeKeyboard() },
    );
  }
}

function assertAdmin(ctx: any): boolean {
  return isAdmin(ctx.from.id);
}

async function showAdminStats(ctx: any) {
  if (!assertAdmin(ctx)) {
    await ctx.reply('Accès réservé à l’administrateur.');
    return;
  }

  const [users, activated, payments, paid, pending, rejected] = await Promise.all([
    supabase.from('bot_users').select('id', { count: 'exact', head: true }),
    supabase.from('bot_users').select('id', { count: 'exact', head: true }).eq('is_activated', true),
    supabase.from('bot_payments').select('id', { count: 'exact', head: true }),
    supabase.from('bot_payments').select('amount_xof').eq('status', 'paid').eq('payment_mode', 'live'),
    supabase.from('bot_payments').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    supabase.from('bot_payments').select('id', { count: 'exact', head: true }).eq('status', 'rejected'),
  ]);

  const errors = [
    users.error,
    activated.error,
    payments.error,
    paid.error,
    pending.error,
    rejected.error,
  ].filter(Boolean);

  if (errors.length) throw errors[0];

  const revenue = (paid.data ?? []).reduce(
    (sum: number, row: any) => sum + Number(row.amount_xof || 0),
    0,
  );

  const inactive = Math.max(0, (users.count ?? 0) - (activated.count ?? 0));

  await ctx.reply(
    `📊 STATISTIQUES MINES VIRTUAL\n\n👥 Utilisateurs inscrits : ${users.count ?? 0}\n✅ Bots activés : ${activated.count ?? 0}\n🔒 Non activés : ${inactive}\n\n💳 Paiements enregistrés : ${payments.count ?? 0}\n⏳ En attente : ${pending.count ?? 0}\n❌ Échoués : ${rejected.count ?? 0}\n💰 Total encaissé (paiements réels confirmés) : ${revenue.toLocaleString('fr-FR')} FCFA`,
    { reply_markup: adminKeyboard() },
  );
}

async function showAdminUsers(ctx: any, page: number) {
  if (!assertAdmin(ctx)) {
    await ctx.reply('Accès réservé à l’administrateur.');
    return;
  }

  const safePage = Math.max(0, page);
  const from = safePage * PAGE_SIZE;

  const { data, count, error } = await supabase.from('bot_users')
    .select(
      'telegram_id, username, first_name, last_name, is_activated, activated_at, created_at, last_seen_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(from, from + PAGE_SIZE - 1);

  if (error) throw error;

  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const keyboard = new InlineKeyboard();

  const lines = (data ?? []).map((user: any, index: number) => {
    const label = [user.first_name, user.last_name].filter(Boolean).join(' ')
      || user.username
      || 'Sans nom';

    const status = user.is_activated ? '✅' : '🔒';

    keyboard.text(
      `${status} ${String(label).slice(0, 24)} · ${user.telegram_id}`,
      `admin_user:${user.telegram_id}:${safePage}`,
    ).row();

    return `${from + index + 1}. ${status} ${label}\n   ID Telegram : ${user.telegram_id}${user.username ? `\n   @${user.username}` : ''}`;
  });

  if (!lines.length) lines.push('Aucun utilisateur enregistré.');

  await ctx.reply(
    `👥 UTILISATEURS (${total})\nPage ${safePage + 1}/${pages}\n\n${lines.join('\n\n')}`,
    {
      reply_markup: keyboard
        .row()
        .text('↩️ Administration', 'admin_panel')
        .text('🏠 Menu', 'home'),
    },
  );

  if (pages > 1) {
    await ctx.reply('Navigation :', {
      reply_markup: adminPaginationKeyboard(safePage, pages, 'users'),
    });
  }
}

async function showAdminUser(ctx: any, telegramId: string, page: number) {
  if (!assertAdmin(ctx)) {
    await ctx.reply('Accès réservé à l’administrateur.');
    return;
  }

  const { data: user, error } = await supabase.from('bot_users')
    .select('*')
    .eq('telegram_id', telegramId)
    .maybeSingle();

  if (error) throw error;

  if (!user) {
    await ctx.reply('Utilisateur introuvable.', { reply_markup: adminKeyboard() });
    return;
  }

  const { data: payments, error: paymentError } = await supabase.from('bot_payments')
    .select('external_reference, amount_xof, operator, phone, status, payment_mode, created_at, paid_at')
    .eq('telegram_id', telegramId)
    .order('created_at', { ascending: false })
    .limit(5);

  if (paymentError) throw paymentError;

  const paymentLines = (payments ?? []).map((p: any) =>
    `• ${p.status.toUpperCase()} — ${Number(p.amount_xof).toLocaleString('fr-FR')} FCFA — ${p.operator ?? '—'} — ${p.phone ?? '—'}\n  Réf. ${p.external_reference}`,
  );

  await ctx.reply(
    `👤 FICHE UTILISATEUR\n\nID Telegram : ${user.telegram_id}\nNom : ${[user.first_name, user.last_name].filter(Boolean).join(' ') || '—'}\nUsername : ${user.username ? `@${user.username}` : '—'}\nActivation : ${user.is_activated ? 'OUI' : 'NON'}\nDate activation : ${user.activated_at ?? '—'}\nInscription : ${user.created_at ?? '—'}\nDernière activité : ${user.last_seen_at ?? '—'}\nProchain signal : ${user.cooldown_until ?? 'Disponible'}\n\n💳 DERNIERS PAIEMENTS\n${paymentLines.length ? paymentLines.join('\n\n') : 'Aucun paiement.'}`,
    { reply_markup: adminUserKeyboard(telegramId, page) },
  );
}

async function showAdminPayments(ctx: any, page: number) {
  if (!assertAdmin(ctx)) {
    await ctx.reply('Accès réservé à l’administrateur.');
    return;
  }

  const safePage = Math.max(0, page);
  const from = safePage * PAGE_SIZE;

  const { data, count, error } = await supabase.from('bot_payments')
    .select(
      'telegram_id, external_reference, amount_xof, operator, phone, status, payment_mode, created_at',
      { count: 'exact' },
    )
    .order('created_at', { ascending: false })
    .range(from, from + PAGE_SIZE - 1);

  if (error) throw error;

  const total = count ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const lines = (data ?? []).map((p: any, i: number) =>
    `${from + i + 1}. ${p.status.toUpperCase()}${p.payment_mode === 'test' ? ' [TEST]' : ''}\n   ${Number(p.amount_xof).toLocaleString('fr-FR')} FCFA · ${p.operator ?? '—'} · ${p.phone ?? '—'}\n   Telegram : ${p.telegram_id}\n   Réf. : ${p.external_reference}`,
  );

  await ctx.reply(
    `💳 HISTORIQUE DES PAIEMENTS (${total})\nPage ${safePage + 1}/${pages}\n\n${lines.length ? lines.join('\n\n') : 'Aucun paiement.'}`,
    { reply_markup: adminPaginationKeyboard(safePage, pages, 'payments') },
  );
}

export function registerHandlers(bot: Bot) {
  bot.command('start', async (ctx) => {
    // Correction TypeScript : ctx.from peut être absent.
    if (!ctx.from) return;

    try {
      await upsertTelegramUser(ctx);
      await ctx.reply(WELCOME, {
        reply_markup: mainKeyboard(isAdmin(ctx.from.id)),
      });
    } catch (error) {
      console.error('Erreur /start:', error);
      await ctx.reply('Impossible de charger ton compte. Réessaie dans quelques instants.');
    }
  });

  bot.command('cancel', async (ctx) => {
    // Correction TypeScript : ctx.from peut être absent.
    if (!ctx.from) return;

    paymentSteps.delete(ctx.from.id);

    await ctx.reply('Opération annulée.', {
      reply_markup: mainKeyboard(isAdmin(ctx.from.id)),
    });
  });

  bot.command('link', async (ctx) => {
    await createLink(ctx);
  });

  bot.callbackQuery('home', async (ctx) => {
    await ctx.answerCallbackQuery();
    paymentSteps.delete(ctx.from.id);

    await ctx.editMessageText(WELCOME, {
      reply_markup: mainKeyboard(isAdmin(ctx.from.id)),
    }).catch(() =>
      ctx.reply(WELCOME, {
        reply_markup: mainKeyboard(isAdmin(ctx.from.id)),
      }),
    );
  });

  bot.callbackQuery('help', async (ctx) => {
    await ctx.answerCallbackQuery();

    await ctx.reply(
      '📖 COMMENT UTILISER MINES VIRTUAL\n\n1️⃣ Active ton bot.\n2️⃣ Ouvre le simulateur et associe-le avec « Lier le simulateur ».\n3️⃣ Démarre une partie.\n4️⃣ Appuie sur « Obtenir un signal ».\n\n⏱️ Un signal utilisateur est disponible toutes les 5 minutes et reste valable 4 minutes.\n🎮 Une partie active doit être synchronisée avec le bot.',
      { reply_markup: backHomeKeyboard() },
    );
  });

  bot.callbackQuery('create_link', async (ctx) => {
    await ctx.answerCallbackQuery();
    await createLink(ctx);
  });

  bot.callbackQuery('profile', async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      const { data: user, error } = await supabase.from('bot_users')
        .select('is_activated, activated_at, cooldown_until, created_at')
        .eq('telegram_id', String(ctx.from.id))
        .maybeSingle();

      if (error) throw error;

      const activated = isAdmin(ctx.from.id) || Boolean(user?.is_activated);
      const cooldown = user?.cooldown_until
        ? new Date(user.cooldown_until).getTime()
        : 0;

      const remaining = Math.max(0, Math.ceil((cooldown - Date.now()) / 1000));

      await ctx.reply(
        `👤 MON COMPTE\n\nID Telegram : ${ctx.from.id}\nStatut : ${isAdmin(ctx.from.id) ? '👑 Administrateur' : activated ? '✅ Activé' : '🔒 Non activé'}\nDélai avant le prochain signal : ${isAdmin(ctx.from.id) ? 'Illimité' : remaining > 0 ? `${Math.floor(remaining / 60)} min ${remaining % 60} s` : 'Disponible'}\n\n${activated ? 'Tu peux utiliser les options du menu.' : 'Active ton bot pour accéder aux fonctionnalités.'}`,
        { reply_markup: mainKeyboard(isAdmin(ctx.from.id)) },
      );
    } catch (error) {
      console.error('Profil:', error);
      await ctx.reply('Impossible de charger ton profil.', {
        reply_markup: backHomeKeyboard(),
      });
    }
  });

  bot.callbackQuery('admin_panel', async (ctx) => {
    await ctx.answerCallbackQuery();

    if (!assertAdmin(ctx)) {
      await ctx.reply('Accès réservé à l’administrateur.', {
        reply_markup: backHomeKeyboard(),
      });
      return;
    }

    await ctx.reply(
      '🛠 PANNEAU ADMINISTRATEUR\n\nAccès administrateur gratuit et illimité. Consulte les statistiques, les utilisateurs, leurs identifiants et les paiements.',
      { reply_markup: adminKeyboard() },
    );
  });

  bot.callbackQuery('admin_stats', async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      await showAdminStats(ctx);
    } catch (error) {
      console.error('Admin stats:', error);
      await ctx.reply('Impossible de charger les statistiques.');
    }
  });

  bot.callbackQuery(/^admin_users:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      await showAdminUsers(ctx, Number(ctx.match[1]));
    } catch (error) {
      console.error('Admin users:', error);
      await ctx.reply('Impossible de charger les utilisateurs.');
    }
  });

  bot.callbackQuery(/^admin_user:(\d+):(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      await showAdminUser(ctx, ctx.match[1], Number(ctx.match[2]));
    } catch (error) {
      console.error('Admin user:', error);
      await ctx.reply('Impossible de charger cette fiche utilisateur.');
    }
  });

  bot.callbackQuery(/^admin_payments:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      await showAdminPayments(ctx, Number(ctx.match[1]));
    } catch (error) {
      console.error('Admin payments:', error);
      await ctx.reply('Impossible de charger les paiements.');
    }
  });

  bot.callbackQuery(/^admin_user_payments:(\d+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    if (!assertAdmin(ctx)) {
      await ctx.reply('Accès réservé à l’administrateur.');
      return;
    }

    try {
      const { data, error } = await supabase.from('bot_payments')
        .select('external_reference, amount_xof, operator, phone, status, payment_mode, created_at')
        .eq('telegram_id', ctx.match[1])
        .order('created_at', { ascending: false });

      if (error) throw error;

      const lines = (data ?? []).map((p: any) =>
        `• ${p.status.toUpperCase()}${p.payment_mode === 'test' ? ' [TEST]' : ''} — ${Number(p.amount_xof).toLocaleString('fr-FR')} FCFA\n  ${p.operator ?? '—'} · ${p.phone ?? '—'}\n  ${p.external_reference}`,
      );

      await ctx.reply(
        `💳 PAIEMENTS DE ${ctx.match[1]}\n\n${lines.length ? lines.join('\n\n') : 'Aucun paiement.'}`,
        { reply_markup: adminKeyboard() },
      );
    } catch (error) {
      console.error('Admin user payments:', error);
      await ctx.reply('Impossible de charger les paiements.');
    }
  });

  bot.callbackQuery('activate', async (ctx) => {
    await ctx.answerCallbackQuery();

    if (isAdmin(ctx.from.id)) {
      const price = config.activationAmount.toLocaleString('fr-FR');

      await ctx.reply(
        `👑 COMPTE ADMINISTRATEUR\n\nTon accès MINES VIRTUAL reste gratuit et illimité. Tu peux néanmoins effectuer un vrai paiement de ${price} FCFA pour tester le parcours de paiement de bout en bout, avec ton propre numéro Mobile Money.\n\nChoisis « Continuer vers le paiement » pour lancer une transaction réelle. Les deux autres boutons servent uniquement aux simulations et ne débitent aucun argent.`,
        { reply_markup: paymentKeyboard(true) },
      );
      return;
    }

    const { data, error } = await supabase.from('bot_users')
      .select('is_activated')
      .eq('telegram_id', String(ctx.from.id))
      .maybeSingle();

    if (error) {
      console.error('Activation status:', error);
      await ctx.reply('Impossible de vérifier ton compte. Réessaie.');
      return;
    }

    if (data?.is_activated) {
      await ctx.reply(
        '✅ Ton bot est déjà activé. Tu peux obtenir des signaux et lier ton simulateur.',
        { reply_markup: mainKeyboard() },
      );
      return;
    }

    const price = config.activationAmount.toLocaleString('fr-FR');

    await ctx.reply(
      `🔓 ACTIVATION DE TON BOT MINES VIRTUAL\n\n💰 Prix d’activation : ${price} FCFA\n\n🎯 Après activation, tu pourras :\n✅ Lier ton simulateur Mines à Telegram.\n✅ Recevoir des signaux directement dans le bot.\n✅ Demander un nouveau signal toutes les 5 minutes.\n✅ Profiter de chaque signal pendant 4 minutes.\n\n📲 Pour activer ton accès, choisis ton pays, ton opérateur et saisis ton numéro Mobile Money. La demande sera lancée directement sur ton téléphone. Pour Wave, tu auras un bouton de paiement dédié.\n\nTon accès est débloqué automatiquement après confirmation du paiement.`,
      { reply_markup: paymentKeyboard(false) },
    );
  });

  bot.callbackQuery('cancel_flow', async (ctx) => {
    await ctx.answerCallbackQuery('Opération annulée');
    paymentSteps.delete(ctx.from.id);

    await ctx.reply('Opération annulée.', {
      reply_markup: mainKeyboard(isAdmin(ctx.from.id)),
    });
  });

  bot.callbackQuery('pay_real', async (ctx) => {
    await ctx.answerCallbackQuery();

    if (!isSebpayConfigured()) {
      await ctx.reply(
        'Le paiement est momentanément indisponible. Réessaie plus tard ou contacte l’administrateur.',
        { reply_markup: backHomeKeyboard() },
      );
      return;
    }

    await ctx.reply(
      '🌍 Dans quel pays se trouve ton numéro Mobile Money ?',
      { reply_markup: countryKeyboard() },
    );
  });

  bot.callbackQuery(/^pay_country:(CI|SN|ML|BF|CM|BJ|TG|GH)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    const country = getCountry(ctx.match[1]);

    if (!country) {
      await ctx.reply('Pays non reconnu.', {
        reply_markup: countryKeyboard(),
      });
      return;
    }

    await ctx.reply(
      `📱 Choisis ton opérateur pour ${country.name} :`,
      { reply_markup: operatorKeyboard(country) },
    );
  });

  bot.callbackQuery(/^pay_operator:(CI|SN|ML|BF|CM|BJ|TG|GH):(wave|orange|mtn|moov)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    const countryCode = ctx.match[1] as CountryCode;
    const operator = ctx.match[2] as Operator;
    const country = getCountry(countryCode);

    if (!country || !country.operators.includes(operator)) {
      await ctx.reply('Cet opérateur n’est pas disponible dans ce pays.', {
        reply_markup: country ? operatorKeyboard(country) : countryKeyboard(),
      });
      return;
    }

    const reference = `MV-${Date.now()}-${randomUUID().slice(0, 8)}`;

    paymentSteps.set(ctx.from.id, {
      kind: 'phone',
      countryCode,
      operator,
      reference,
    });

    await ctx.reply(
      `📱 NUMÉRO MOBILE MONEY\n\nPays : ${country.name}\nOpérateur : ${OPERATOR_LABEL[operator]}\n\nEnvoie maintenant le numéro à utiliser pour le paiement.`,
      { reply_markup: cancelKeyboard() },
    );
  });

  bot.callbackQuery('pay_test_success', async (ctx) => {
    await ctx.answerCallbackQuery();

    if (!assertAdmin(ctx)) {
      await ctx.reply('Accès réservé à l’administrateur.');
      return;
    }

    const reference = `TEST-${Date.now()}-${randomUUID().slice(0, 6)}`;

    try {
      await savePayment({
        telegramId: ctx.from.id,
        reference,
        status: 'paid',
        mode: 'test',
        payload: { simulated: true, outcome: 'success' },
      });

      await ctx.reply(
        `🧪 Simulation réussie\n\nRéférence : ${reference}\nMontant simulé : ${config.activationAmount.toLocaleString('fr-FR')} FCFA\n\nAucun paiement réel n’a été lancé.`,
        { reply_markup: adminKeyboard() },
      );
    } catch (error) {
      console.error('Admin test success:', error);
      await ctx.reply('Impossible d’enregistrer le test. Vérifie la base de données.');
    }
  });

  bot.callbackQuery('pay_test_fail', async (ctx) => {
    await ctx.answerCallbackQuery();

    if (!assertAdmin(ctx)) {
      await ctx.reply('Accès réservé à l’administrateur.');
      return;
    }

    const reference = `TEST-${Date.now()}-${randomUUID().slice(0, 6)}`;

    try {
      await savePayment({
        telegramId: ctx.from.id,
        reference,
        status: 'rejected',
        mode: 'test',
        payload: { simulated: true, outcome: 'failure' },
      });

      await ctx.reply(
        `🧪 Simulation d’échec enregistrée\n\nRéférence : ${reference}\nAucun paiement réel n’a été lancé.`,
        { reply_markup: adminKeyboard() },
      );
    } catch (error) {
      console.error('Admin test fail:', error);
      await ctx.reply('Impossible d’enregistrer le test. Vérifie la base de données.');
    }
  });

  bot.callbackQuery(/^pay_verify:(.+)$/, async (ctx) => {
    await ctx.answerCallbackQuery();

    try {
      await verifyPayment(ctx, ctx.match[1]);
    } catch (error) {
      console.error('Vérification paiement:', error);
      await ctx.reply('Erreur pendant la vérification. Réessaie dans un instant.');
    }
  });

  bot.on('message:text', async (ctx) => {
    const step = paymentSteps.get(ctx.from.id);

    if (!step || ctx.message.text.startsWith('/')) return;

    if (step.kind === 'phone') {
      const country = getCountry(step.countryCode);

      if (!country) {
        paymentSteps.delete(ctx.from.id);
        await ctx.reply('Pays non reconnu. Recommence le paiement.', {
          reply_markup: paymentKeyboard(),
        });
        return;
      }

      const phoneInput = ctx.message.text.trim();

      if (hasForeignCountryCode(phoneInput, country)) {
        await ctx.reply(
          `Le numéro saisi ne correspond pas au pays sélectionné (${country.name}). Renvoie le numéro de ce pays.`,
          { reply_markup: cancelKeyboard() },
        );
        return;
      }

      if (!isPlausiblePhone(phoneInput, country)) {
        await ctx.reply(
          `Le numéro saisi ne semble pas valide pour ${country.name}. Vérifie les chiffres et renvoie-le.`,
          { reply_markup: cancelKeyboard() },
        );
        return;
      }

      const operatorCheck = checkPhoneOperator(phoneInput, country, step.operator);

      if (operatorCheck === 'mismatch') {
        await ctx.reply(
          `❌ Ce numéro ne semble pas appartenir à ${OPERATOR_LABEL[step.operator]}. Tu as choisi ${OPERATOR_LABEL[step.operator]}, mais le préfixe indique un autre réseau. Vérifie ton numéro ou choisis le bon opérateur.`,
          { reply_markup: operatorKeyboard(country) },
        );

        paymentSteps.delete(ctx.from.id);
        return;
      }

      const phone = normalizeMsisdn(phoneInput, country.dial);

      try {
        await savePayment({
          telegramId: ctx.from.id,
          reference: step.reference,
          status: 'pending',
          mode: 'live',
          operator: step.operator,
          phone,
        });

        const result = await sebpay.createCheckout({
          amount: config.activationAmount,
          phone,
          operator: step.operator,
          countryCode: step.countryCode,
          externalReference: step.reference,
        });

        if (result.kind === 'error') {
          paymentSteps.delete(ctx.from.id);

          await supabase.from('bot_payments')
            .update({
              status: 'rejected',
              provider_payload: { error: result.message },
            })
            .eq('external_reference', step.reference);

          await ctx.reply(`❌ ${result.message}`, {
            reply_markup: paymentKeyboard(),
          });
          return;
        }

        if (result.kind === 'otp_required') {
          paymentSteps.set(ctx.from.id, {
            kind: 'otp',
            countryCode: step.countryCode,
            operator: step.operator,
            reference: step.reference,
            phone,
          });

          await supabase.from('bot_payments')
            .update({
              provider_payload: {
                otp_required: true,
                ussd_code: result.ussdCode,
              },
            })
            .eq('external_reference', step.reference);

          await ctx.reply(
            `${result.message}\n\nSaisis uniquement le code de validation reçu. Ne communique jamais ton code PIN Mobile Money.`,
            { reply_markup: cancelKeyboard() },
          );
          return;
        }

        const providerPayload = {
          kind: result.kind,
          message: result.message,
          ...(result.kind === 'redirect' ? { provider_link: result.url } : {}),
        };

        await supabase.from('bot_payments')
          .update({
            provider_tx_id: result.providerTxId,
            provider_payload: providerPayload,
          })
          .eq('external_reference', step.reference);

        paymentSteps.delete(ctx.from.id);

        if (result.kind === 'redirect' && step.operator === 'wave') {
          await ctx.reply(
            `🌊 Ta demande Wave est prête pour le ${country.name}. Appuie sur le bouton ci-dessous pour payer avec le numéro +${phone}. Une fois le paiement terminé, reviens ici pour le confirmer.`,
            {
              reply_markup: wavePaymentKeyboard(
                step.reference,
                result.url,
                `+${phone}`,
              ),
            },
          );
        } else if (result.kind === 'redirect') {
          await ctx.reply(
            'Ta demande de paiement est prête. Appuie sur le bouton ci-dessous pour continuer, puis reviens vérifier le paiement.',
            {
              reply_markup: providerPaymentKeyboard(step.reference, result.url),
            },
          );
        } else {
          await ctx.reply(paymentPendingMessage(step.operator), {
            reply_markup: verifyKeyboard(step.reference),
          });
        }
      } catch (error) {
        console.error('Création paiement:', error);
        paymentSteps.delete(ctx.from.id);

        await ctx.reply(
          'Une erreur est survenue pendant le lancement du paiement. Réessaie dans quelques instants.',
          { reply_markup: paymentKeyboard() },
        );
      }

      return;
    }

    if (step.kind === 'otp') {
      const otpCode = ctx.message.text.trim();

      if (!/^\d{4,8}$/.test(otpCode)) {
        await ctx.reply(
          'Code de validation invalide. Envoie uniquement le code numérique reçu.',
          { reply_markup: cancelKeyboard() },
        );
        return;
      }

      try {
        const result = await sebpay.createCheckout({
          amount: config.activationAmount,
          phone: step.phone,
          operator: step.operator,
          countryCode: step.countryCode,
          externalReference: step.reference,
          otpCode,
        });

        if (result.kind === 'error') {
          await ctx.reply(
            `❌ ${result.message}\n\nTu peux vérifier le code ou annuler.`,
            { reply_markup: cancelKeyboard() },
          );
          return;
        }

        if (result.kind === 'otp_required') {
          await ctx.reply(
            `${result.message}\n\nSaisis le nouveau code reçu si nécessaire.`,
            { reply_markup: cancelKeyboard() },
          );
          return;
        }

        paymentSteps.delete(ctx.from.id);

        const providerPayload = {
          kind: result.kind,
          otp_submitted: true,
          message: result.message,
          ...(result.kind === 'redirect' ? { provider_link: result.url } : {}),
        };

        await supabase.from('bot_payments')
          .update({
            provider_tx_id: result.providerTxId,
            provider_payload: providerPayload,
          })
          .eq('external_reference', step.reference);

        if (result.kind === 'redirect' && step.operator === 'wave') {
          await ctx.reply(
            '🌊 Termine le paiement Wave avec le bouton ci-dessous, puis vérifie le statut ici.',
            {
              reply_markup: wavePaymentKeyboard(
                step.reference,
                result.url,
                `+${step.phone}`,
              ),
            },
          );
        } else if (result.kind === 'redirect') {
          await ctx.reply(
            'Appuie sur le bouton pour continuer le paiement, puis vérifie son statut ici.',
            {
              reply_markup: providerPaymentKeyboard(step.reference, result.url),
            },
          );
        } else {
          await ctx.reply(
            'Code transmis. Valide la demande sur ton téléphone, puis vérifie le paiement :',
            { reply_markup: verifyKeyboard(step.reference) },
          );
        }
      } catch (error) {
        console.error('OTP paiement:', error);
        await ctx.reply(
          'Impossible de transmettre le code de validation. Réessaie.',
          { reply_markup: cancelKeyboard() },
        );
      }
    }
  });

  bot.callbackQuery('get_signal', async (ctx) => {
    await ctx.answerCallbackQuery();

    const id = ctx.from.id;

    if (!(await requireActivated(ctx, 'obtenir un signal'))) return;

    if (!isAdmin(id)) {
      const { data: user, error } = await supabase.from('bot_users')
        .select('cooldown_until')
        .eq('telegram_id', String(id))
        .maybeSingle();

      if (error) {
        console.error('Lecture utilisateur:', error);
        await ctx.reply('Erreur de lecture du compte.', {
          reply_markup: mainKeyboard(),
        });
        return;
      }

      const until = user?.cooldown_until
        ? new Date(user.cooldown_until).getTime()
        : 0;

      const remaining = Math.ceil((until - Date.now()) / 1000);

      if (remaining > 0) {
        await ctx.reply(
          `⏳ Tu pourras demander un nouveau signal dans ${Math.floor(remaining / 60)} min ${remaining % 60} s.`,
          { reply_markup: mainKeyboard() },
        );
        return;
      }
    }

    const { data: game, error: gameError } = await supabase.from('game_sessions')
      .select('*')
      .eq('telegram_id', String(id))
      .eq('status', 'active')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (gameError) {
      console.error('Lecture partie:', gameError);
      await ctx.reply('Erreur lors de la lecture de la partie.', {
        reply_markup: mainKeyboard(isAdmin(id)),
      });
      return;
    }

    if (!game || Date.now() - new Date(game.updated_at).getTime() > 15 * 60 * 1000) {
      await ctx.reply(
        '🎮 Aucune partie active détectée. Lie ton simulateur puis démarre une nouvelle partie.',
        { reply_markup: mainKeyboard(isAdmin(id)) },
      );
      return;
    }

    const mines = new Set<number>(game.mine_positions ?? []);
    const opened = new Set<number>(game.opened_positions ?? []);

    const candidates = Array.from({ length: 25 }, (_, i) => i)
      .filter(i => !mines.has(i) && !opened.has(i));

    if (candidates.length < 4) {
      await ctx.reply(
        'Il ne reste pas assez de cases sûres non ouvertes pour produire quatre coordonnées. Relance une partie.',
        { reply_markup: mainKeyboard(isAdmin(id)) },
      );
      return;
    }

    for (let i = candidates.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }

    const safe = candidates.slice(0, 4).sort((a, b) => a - b);
    const expiresAt = new Date(
      Date.now() + config.signalValiditySeconds * 1000,
    ).toISOString();

    const { error: signalError } = await supabase.from('signal_requests').insert({
      telegram_id: String(id),
      game_session_id: game.id,
      safe_positions: safe,
      expires_at: expiresAt,
    });

    if (signalError) {
      console.error('Save signal:', signalError);
      await ctx.reply('Impossible d’enregistrer le signal.', {
        reply_markup: mainKeyboard(isAdmin(id)),
      });
      return;
    }

    if (!isAdmin(id)) {
      const until = new Date(
        Date.now() + config.signalCooldownSeconds * 1000,
      ).toISOString();

      const { error: cooldownError } = await supabase.from('bot_users')
        .update({ cooldown_until: until })
        .eq('telegram_id', String(id));

      if (cooldownError) {
        console.error('Cooldown:', cooldownError);
        await ctx.reply(
          'Signal généré, mais impossible d’enregistrer le délai. Contacte l’administrateur.',
          { reply_markup: mainKeyboard() },
        );
        return;
      }
    }

    const stars = new Set(safe);

    const board = Array.from({ length: 5 }, (_, r) =>
      Array.from({ length: 5 }, (_, c) =>
        stars.has(r * 5 + c) ? '⭐️' : '🟦',
      ).join(''),
    ).join('\n');

    await ctx.reply(
      `⏰ Validité : ${Math.round(config.signalValiditySeconds / 60)} minutes\n\n✅ Signal confirmé ✅\n💣 Mines : ${game.mine_count}\n\n${board}`,
      { reply_markup: mainKeyboard(isAdmin(id)) },
    );
  });

  bot.catch((err) => console.error('Erreur Telegram:', err));
}

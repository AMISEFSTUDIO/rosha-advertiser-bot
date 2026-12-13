// The bot's command menu (the "/" list in Telegram). Admins get /admin in their own list.

const USER_COMMANDS = [
  { command: 'start', description: '🏠 شروع و منوی اصلی' },
  { command: 'new', description: '🚀 ثبت درخواست تبلیغ' },
  { command: 'requests', description: '📋 درخواست‌های تبلیغ من' },
  { command: 'menu', description: '📋 نمایش منو' },
  { command: 'help', description: '🧑‍🏫 راهنما' },
  { command: 'id', description: '🆔 آیدی عددی من' },
  { command: 'cancel', description: '✖️ لغو عملیات جاری' },
];

const ADMIN_COMMANDS = [{ command: 'admin', description: '👑 پنل مدیریت' }, ...USER_COMMANDS];

export async function setDefaultCommands(io) {
  await io.call('setMyCommands', { commands: USER_COMMANDS });
  await io.tryCall('setMyDescription', {
    description:
      'روشا | تبلیغات تلگرام و شبکه نمایش‌دهندگان\n\n🚀 تبلیغ‌دهنده: ثبت درخواست تبلیغ (ممبری، ویویی، آپلودری، تلگرام ادز و پروکسی)\n📡 نمایش‌دهنده: کسب درآمد تتری از کانال یا ربات خود\n💵 برداشت با تتر (BEP20 / TRC20) یا ترون (TRX)',
  });
  await io.tryCall('setMyShortDescription', { short_description: 'روشا | تبلیغات تلگرام و کسب درآمد از کانال و ربات' });
}

export async function setAdminCommands(io, tgId) {
  return io.tryCall('setMyCommands', { commands: ADMIN_COMMANDS, scope: { type: 'chat', chat_id: tgId } });
}

export async function clearAdminCommands(io, tgId) {
  return io.tryCall('deleteMyCommands', { scope: { type: 'chat', chat_id: tgId } });
}

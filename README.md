# 🚀 ربات یکپارچه روشا — @RoshaAgencybot

ربات اصلی روشا روی **Telegram Serverless** (`tgcloud`) که هر دو بخش **تبلیغ‌دهنده** (`@RoshaAgencybot`) و **شبکه نمایش‌دهندگان** (منتقل‌شده از `@AdsRoshabot`) را به صورت کاملاً یکپارچه در یک ربات JavaScript اجرا می‌کند.

---

## ✨ امکانات یکپارچه

| بخش | توضیح |
| --- | --- |
| 🚀 ثبت درخواست تبلیغ (`/new`) | یوزرنیم، لینک یا فوروارد پست کانال ← انتخاب سریع از کانال‌های ذخیره‌شده (`adv_channels`) ← نوع تبلیغ ← توضیحات اختیاری ← اتصال به کارشناس + ارسال کارت و دکمه «ساخت کمپین در شبکه» برای ادمین‌ها |
| 📋 درخواست‌های من (`/requests`) | پیگیری درخواست‌های تبلیغ و پیشرفت کمپین شبکه متصل به آن‌ها |
| 🔥 تبلیغ‌های فعال و رسانه‌ها | ثبت کانال/ربات، دریافت لینک اختصاصی یا پست تبلیغ، ردیابی جوین/لفت و بازدید، و درآمد تتری |
| 💳 امور مالی و کیف پول | موجودی، انتقال داخلی، برداشت با USDT (TRC20/BEP20) یا TRX، تاریخچه تراکنش‌ها و دفتر کل دوطرفه (`ledger_txs` / `ledger_entries`) |
| ⚙️ پنل مدیریت (`/admin`) | کارتابل درخواست‌های تبلیغ (`Arl/Arv/Ars/Arc`)، بررسی رسانه‌ها، کمپین‌های شبکه، سفارش‌ها و واریزهای قدیمی، تنظیمات سه‌لایه، پیام همگانی (با رد کردن کاربران بلاک‌شده `my_chat_member`) و آمار یکپارچه |

---

## 🔗 ارتباط داخلی و ساختار

- سفارش‌ها/کمپین‌های داخلی (`internal_bridge.js` و `campaign_events.js`) بدون نیاز به پیام بین ربات‌ها مستقیماً با `net_campaigns` و `requests` همگام می‌شوند (با حفظ fallback به `outbox` برای حالت‌های خارجی).
- ابزار مدیریت بکاپ، انتقال داده از `@AdsRoshabot` و بازگشت به حالت دو ربات در `scripts/backup-restore.mjs` قرار دارد (توکن‌ها فقط از `ADV_TGCLOUD_TOKEN` و `PUB_TGCLOUD_TOKEN` خوانده می‌شوند):

```bash
# بکاپ کامل کد، دیتابیس و وب‌هوک هر دو ربات
node scripts/backup-restore.mjs backup --out=backups/pre-merge

# ارتقای اسکیما و انتقال کامل داده‌های @AdsRoshabot به @RoshaAgencybot
node scripts/backup-restore.mjs migrate-to-rosha

# فعال‌سازی ربات هدایت‌کننده موقت روی @AdsRoshabot (بدون تغییر دیتابیس آن)
node scripts/backup-restore.mjs redirect-old --target=RoshaAgencybot

# بازگشت به حالت دو ربات جدا (دقیقاً پیش از ادغام یا همراه با داده‌های جدید هر دو سمت)
node scripts/backup-restore.mjs rollback --mode=exact
node scripts/backup-restore.mjs rollback --mode=split
```

## 🛠 تست و استقرار

```bash
npm install
npm test
npx tgcloud push
npx tgcloud migrate
```

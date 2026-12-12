# دستورالعمل استاندارد استقرار پلاگین پروداکشن (SOP)

## پیشگیری از درخت ناقص هنگام جایگزینی ZIP (In-Place Unzip Race)

**هدف:** هیچ درخواست PHP نباید درخت **نیمه‌استخراج‌شده** پلاگین را ببیند. این سند «downtime صفر» یا «۱۰۰٪ کد ۲۰۰ هنگام دو rename» را ادعا نمی‌کند.

علت Fatal لحظه‌ای `require(): Failed opening required .../src/FrameworkClosure/functions-closure.php` در `autoload_real.php` این است که `vendor/autoload.php` روی دیسک می‌نشیند قبل از اینکه هدف `autoload.files` نوشته شود. دفاع اصلی استخراج کامل در پوشهٔ هم‌جوار و سپس دو `rename` است. ترتیب مدخل ZIP فقط دفاع مکمل است.

---

## ۱. چرا استخراج روی پوشهٔ زنده خطرناک است

خطای مشاهده‌شده:

```text
Fatal error: require(): Failed opening required
'/home/example/public/wp-content/plugins/<consumer-slug>/vendor/composer/../../src/FrameworkClosure/functions-closure.php'
in .../vendor/composer/autoload_real.php on line 41
```

اگر ZIP مستقیماً روی `wp-content/plugins/<consumer-slug>` باز شود:

1. اتولودر کامپوزر (`vendor/autoload.php` و `vendor/composer/autoload_real.php`) زودتر از `src/FrameworkClosure/functions-closure.php` روی دیسک می‌نشیند.
2. یک درخواست وب، کرون، یا صفحهٔ فعال‌سازی `vendor/autoload.php` را لود می‌کند.
3. `autoload_real.php` همان `require $file` سخت را اجرا می‌کند و Fatal می‌دهد.
4. چند ثانیه بعد unzip تمام می‌شود و درخواست بعدی سبز است.

### گارد `file_exists` دور `require` کامپوزر ممنوع است

پنهان‌کردن غیبت فایل با `if (file_exists) require` ضدالگوی **fail-open** است. اگر فایل واقعاً غایب باشد، فتال به «توابع تعریف‌نشده» یا TypeError بعدی تبدیل می‌شود. آرتیفکت خراب باید **fail-closed** بماند: deploy یا health رد شود.

---

## ۲. دستورالعمل استقرار دستی در سی‌پنل (cPanel File Manager)

> **قانون:** ZIP را هرگز داخل پوشهٔ زندهٔ پلاگین استخراج نکنید.

### مرحله ۱: آپلود آرتیفکت

فایل ZIP (مانند `<consumer-slug>-profile-s.zip`) را در `wp-content/plugins/` آپلود کنید؛ نه داخل `<consumer-slug>`.

### مرحله ۲: استخراج در پوشهٔ موقت هم‌جوار

1. در `wp-content/plugins/` پوشهٔ موقت بسازید، مثلاً `.deploy-staging`.
2. ZIP را داخل `.deploy-staging` اکسترکت کنید تا درخت کامل `<consumer-slug>/` شکل بگیرد.

وردپرس «Upload Plugin» هم اتمیک نیست (unzip در `upgrade/`، حذف پوشهٔ قدیم، کپی). همان روش sibling را ترجیح بدهید.

### مرحله ۳: چک‌لیست سلامت قبل از سوئیچ

روی درخت staging، وجود و غیرخالی بودن این فایل‌ها را بررسی کنید:

- [ ] `{slug}.php` (بوت‌استرپ؛ برای این پلاگین `<consumer-slug>.php`)
- [ ] `src/FrameworkClosure/functions-closure.php`
- [ ] `vendor/autoload.php`
- [ ] `vendor/composer/autoload_real.php`
- [ ] `artifact-manifest.json`

اگر `functions-closure.php` نیست، سوئیچ نکنید.

### مرحله ۴: دو rename پیاپی (هر کدام اتمیک؛ جفتشان یک syscall نیست)

1. `<consumer-slug>` ➔ `<consumer-slug>-old`
2. `.deploy-staging/<consumer-slug>` ➔ `<consumer-slug>`

بین این دو rename یک شکاف کوتاه هست که وردپرس پلاگین را «غیرموجود» می‌بیند. این با Fatal درخت ناقص فرق دارد و نباید «عملیات اتمیک صفر میلی‌ثانیه» نامیده شود.

### مرحله ۵: تأیید و در صورت امکان ریست OPcache

1. یک درخواست به `/wp-admin/` بزنید. اگر Fatal نبود ادامه دهید.
2. اگر کنترل‌پنل «Restart PHP» یا `opcache_reset()` دارد، کش بایت‌کد را بازنشانی کنید. OPcache علت **این** پیام `Failed opening` نیست، ولی کلاس‌های قدیمی را در حافظه نگه می‌دارد.
3. **اثبات هویت بایت‌کد اجراشونده (الزامی):** پس از ریست، هویت بیلد اجراشونده را از خود کد در حال اجرا بخوانید، نه از دیسک. هر آرتیفکت فایل `build-identity.php` دارد؛ درخواست مستقیم به آن (با کوئری `?wpdev_build_identity=1`) شناسهٔ بیلد (`build_id`) را از PHP در حال اجرا برمی‌گرداند. این شناسه باید با بیلد تأییدشدهٔ همان انتشار یکی باشد؛ در غیر این صورت، پول وب هنوز بایت‌کد قدیمی را اجرا می‌کند و انتشار را موفق تلقی نکنید (حادثهٔ DRM دقیقاً همین بود: دیسک درست، اجرا کهنه).

### مرحله ۶: پاک‌سازی

پس از تأیید: `<consumer-slug>-old` و ZIP آپلودشده را حذف کنید.

---

## ۳. استقرار با SSH / CLI

اسکریپت جدید در مسیرهای منسوخ ننویسید. همان `atomicDeployPlugin()` در `@wpdev/standalone-build` منبع حقیقت است. `deploy-standalone-plugin.mjs` فقط wrapper نازک همان تابع است.

از مسیر `wp-content`:

```bash
# Wrapper: ZIP از قبل ساخته‌شده را sibling-staging می‌کند
node build-standalone.mjs --deploy-zip=/path/to/<consumer-slug>-profile-s.zip <consumer-slug>

# فراخوانی مستقیم موتور
node <path-to-engine>/packages/standalone-build/deploy-standalone-plugin.mjs \
  /path/to/<consumer-slug>-profile-s.zip <consumer-slug> \
  --plugins-dir=/path/to/wp-content/plugins
```

بیلد+دیپلوی از منبع (`--deploy --force --obfuscate`) مسیر جدا است و ZIP ازپیش‌ساخته را جایگزین نمی‌کند:

```bash
node build-standalone.mjs --targets=<consumer-slug> --obfuscate --force --deploy
```

### کارهایی که CLI انجام می‌دهد

1. قفل PID برای جلوگیری از دو استقرار هم‌زمان.
2. بررسی ریشهٔ منفرد ZIP و مانیفست.
3. استخراج کامل در sibling staging (نه روی پوشهٔ زنده).
4. preflight fail-closed: بوت‌استرپ غیرخالی، `functions-closure.php` برای مصرف‌کننده‌های فریم‌ورک، و هر هدف `autoload.files` با `php -l`.
5. دو `rename` + `fsync` روی پوشهٔ والد `plugins/`.
6. اگر verify بعد از سوئیچ شکست بخورد، backup برگردانده می‌شود.
7. **اثبات رانتایم وب پیش از commit:** ترتیب اجباری اکنون چنین است: preflight و backup → نصب و تأیید digest روی دیسک → refresh پول وب با آداپتور متعلق به اپراتور (`--runtime-refresh-cmd`، مثلاً reload سرویس FPM یا restart کانتینر؛ هرگز از داخل هندلر HTTP عمومی) → probe هویت بیلد از کد در حال اجرا (`--health-url`؛ پاسخ JSON باید `build_id` همان بیلد تأییدشده را بدهد) → ثبت receipt و commit ژورنال → حذف backup. پاسخ HTTP 200 به‌تنهایی پذیرفته نیست: بایت‌کد کهنهٔ OPcache روی همان مسیر، 200 سالم اما با هویت بیلد قبلی برمی‌گرداند و باید rollback شود.
8. `opcache_reset()` در CLI حذف شده است: کش CLI SAPI به پول وب ربطی ندارد و اثبات محسوب نمی‌شود. refresh واقعی فقط با آداپتور اپراتور (بند ۷) انجام می‌شود.

حالت‌های شواهد رانتایم در receipt با فیلد `runtimeVerification` ثبت می‌شود: `verified` (هویت از کد در حال اجرا تأیید شد)، `filesystem-only` (فقط دیسک ثابت شد؛ برای تحویل پروداکشن وب کافی نیست)، یا نبود فیلد (رسی legacy). برای انتشار وب پروداکشن از `--require-runtime-verification` استفاده کنید؛ بدون `--health-url` خطای fail-closed می‌گیرید. در rollback نیز پس از برگرداندن دیسک، refresh+probe روی بیلد قبلی با کانتکست تازه اجرا می‌شود؛ اگر اثبات وب در دسترس نباشد وضعیت `recovery-needed` ثبت می‌شود و نباید rollback را «کامل» تلقی کرد.

---

## ۴. مدیریت درخواست‌های در حال اجرا و تخلیهٔ ترافیک (In-Flight Request Drain)

### سناریوی ریسک شکاف دو rename و late-include

دو `rename` پیاپی در حد چند میلی‌ثانیه بین حذف نام قدیم و نشستن نام جدید شکاف زمانی دارند. علاوه بر این:

1. درخواستی که **قبل از swap** شروع شده و اتولودر کامپوزر را لود کرده است، اگر پس از swap بخواهد کلاسی را با `require` دیرهنگام لود کند، ممکن است با فایل جدید یا غیبت فایل در لحظهٔ شکاف مواجه شده و Fatal بخورد.
2. ایجاد صرف فایل `.maintenance` وردپرس این خطر را برطرف نمی‌کند، زیرا درخواست‌هایی که از قبل وارد PHP شده‌اند همچنان تا انتها اجرا می‌شوند.

### راهکار استاندارد عملیاتی

1. **توقف ترافیک ورودی جدید (Traffic Pause / Ingress Gate):**
   - در لایهٔ وب‌سرور، Load Balancer، Cloudflare، یا Reverse Proxy (مانند Nginx)، ورود درخواست‌های جدید برای چند ثانیه متوقف یا با کد ۵۰۳ موقت معلق شود.
   - گیت ترافیک باید **کاملاً خارج از پوشهٔ پلاگینی** باشد که در حال جایگزینی است.
2. **تخلیهٔ درخواست‌های جاری (Drain):**
   - پیش از اجرای دو `rename`، به مدت ۲ تا ۵ ثانیه فرصت داده شود تا درخواست‌های وب و Workerهای جاری PHP-FPM که در حال اجرای کد قدیمی هستند به اتمام برسند.
   - سرویس‌های Background Worker و WP-Cron مرتبط در حین عملیات pause شوند.
3. **شفافیت در نبود مکانیزم Drain در هاست اشتراکی:**
   - اگر هاست امکان توقف ترافیک یا drain دقیق را فراهم نمی‌کند، این وضعیت باید تحت عنوان **«کاهش ریسک با downtime کنترل‌شده»** گزارش شود، نه ادعای غیرواقعی «تضمین صفر خطا یا صفر downtime».

---

## ۵. اثبات هویت رانتایم وب (Web Runtime Identity Proof) پیش از Commit و حذف Backup

چک سلامت قدیمی («HTTP 200 و نبود Fatal») کافی نیست و دیگر معیار پذیرش نیست. معیار اکنون **هویت بیلد اجراشونده** است:

1. **نقطهٔ probe:** هر آرتیفکت فایل `build-identity.php` دارد. درخواست به آن با `?wpdev_build_identity=1` فقط وقتی مسیر درخواست خودِ فایل باشد، JSON برمی‌گرداند: `{"build_id": "...", "consumer": "...", "profile": "...", "ready": true}`. این پاسخ از کد PHP در حال اجرا تولید می‌شود، نه از خواندن مانیفست روی دیسک.
2. **پذیرش:** `build_id` پاسخ باید دقیقاً برابر هویت بیلد تأییدشده (از مانیفست آرتیفکت) باشد. بایت‌کد کهنهٔ OPcache هویت بیلد قبلی را برمی‌گرداند و fail-closed می‌شود — حتی اگر HTTP 200 سالم باشد. پاسخ‌های redirect به لاگین، بدنهٔ HTML، یا پیام Fatal نیز رد می‌شوند.
3. **توکن جدا از هویت است:** هدر `X-WPDev-Health-Token` فقط احراز هویت ترنسپورت probe است؛ قبولی هرگز از روی echo توکن صادر نمی‌شود. اعتبارسنجی credential با اثبات هویت کاندید قاطی نمی‌شود.
4. **ترتیب با refresh:** ابتدا آداپتور refresh اپراتور (`--runtime-refresh-cmd`) پول وب را reload می‌کند، سپس probe اجرا می‌شود. refresh داخل هندلر HTTP عمومی ممنوع است.
5. **شکست و Rollback:** refresh ناموفق، timeout پروب، یا mismatch هویت یعنی rollback فوری به backup و نگه‌داشتن backup تا اثبات رانتایم نسخهٔ قبلی؛ backup پیش از commit پایدار و اثبات وب هرگز حذف نمی‌شود.
6. **حالت filesystem-only:** اگر `--health-url` پیکربندی نشده باشد، شواهد دیسک با وضعیت `filesystem-only` ثبت می‌شود و **برای تحویل وب پروداکشن کافی نیست**. انتشار وب پروداکشن باید با `--require-runtime-verification` انجام شود تا پیکربندی ناقص در همان ابتدا fail-closed شود.

نمونهٔ فراخوانی مستقیم:

```bash
node <path-to-engine>/packages/standalone-build/deploy-standalone-plugin.mjs \
  /path/to/<consumer-slug>-profile-s.zip <consumer-slug> \
  --plugins-dir=/path/to/wp-content/plugins \
  --health-url=https://<site>/wp-content/plugins/<consumer-slug>/build-identity.php?wpdev_build_identity=1 \
  --runtime-refresh-cmd='systemctl reload php-fpm' \
  --require-runtime-verification
```

نکتهٔ scope: شواهد receipt فقط پول/اندپوینتی را ثابت می‌کند که probe واقعاً به آن رسیده است (`runtimeVerification.scope`). با چند پول یا replica، برای هر scope باید اثبات جداگانه داشته باشید.

---

## ۶. تفکیک SAPI در OPcache و عدم کفایت دستور CLI

1. اجرای دستور `php -r "opcache_reset();"` در خط فرمان (CLI) فقط حافظهٔ کش **CLI SAPI** را پاک می‌کند و **هیچ تأثیری روی وب‌سرور و PHP-FPM یا LiteSpeed (lsphp)** ندارد، زیرا حافظهٔ اشتراکی (SHM) آن‌ها کاملاً تفکیک‌شده است.
2. ریست واقعی کش بایت‌کد وب باید از طریق:
   - ری‌لود یا ری‌استارت سرویس وب رانتایم (مثلاً `systemctl reload php-fpm` یا ابزار Restart PHP در cPanel).
   - یا ارسال سیگنال بازنشانی اختصاصی هاست انجام گیرد.
3. **ممنوعیت Endpoint عمومی:** هرگز فایل یا اندپوینت بدون احراز هویت وب برای فراخوانی `opcache_reset()` روی سایت ایجاد نکنید.
4. تنظیمات کلیدی محیط هاست مانند `opcache.validate_timestamps` و `opcache.revalidate_freq` باید همواره در لاگ گزارش استقرار ثبت شوند.

---

## ۷. تحلیل ریشه‌ای حادثهٔ پروداکشن (Root Cause Analysis - RCA)

1. علت فتال مشاهده‌شده در پروداکشن به عنوان **«فرضیهٔ سازگار با درخت ناقص در اثر استخراج درجا (In-Place Unzip)»** ثبت می‌شود.
2. تا زمان جمع‌آوری تمام لاگ‌های ثانیه‌ای، هشدارهای قبل از فتال، روش دقیق آپلود، هش واقعی ZIP نصب‌شده روی سرور و دسترسی‌های فایل، ادعای قطعیت ۱۰۰٪ ثبت نشود.
3. **توجه:** وجود یک فایل در فایل ZIP روی کامپیوتر توسعه‌دهنده به هیچ وجه اثبات نمی‌کند که درخت پوشه روی دیسک سرور در لحظهٔ اجرای درخواست کامل بوده است.

---

## ۸. Rollback فوری

### در File Manager

1. پوشهٔ جاری را به `<consumer-slug>-broken` تغییر نام دهید.
2. `<consumer-slug>-old` (یا نام توکن backup) را به `<consumer-slug>` برگردانید.

### در SSH / CLI

```bash
mv wp-content/plugins/<consumer-slug> wp-content/plugins/<consumer-slug>-broken && \
mv wp-content/plugins/<consumer-slug>-old wp-content/plugins/<consumer-slug>
```

---

## ۹. آنچه این SOP تضمین نمی‌کند

- ترتیب ZIP (closure قبل از `vendor/autoload.php`) جایگزین استخراج sibling نیست؛ unzip درجا ذاتاً ناامن می‌ماند.
- حذف `functions-closure.php` از `composer autoload.files` بدون تست سازگاری جداگانه.
- پچ کردن `autoload_real.php` تولیدشدهٔ Composer.
- سبز ماندن سایت اگر فایل اجباری از آرتیفکت غایب باشد.
- تضمین صفر خطا هنگام سوئیچ بدون توقف/drain ترافیک در هاست‌های بدون لود بالانسر.

---

## ۴. گیت ممیزی آرتیفکت پیش از استقرار (Artifact Audit Gate)

`deploy-standalone-plugin.mjs` پیش از هر تراکنش deploy، آرتیفکت را با
`verify-release-artifact.mjs` ممیزی می‌کند (fail-closed). این گیت از دو حادثهٔ
واقعی production بسته شده است:

1. **ZIP خارج از pipeline** — zip کردن مستقیم درخت dev، vendor کامل با پکیج‌های
   dev (phpunit/phpstan/rector با `files` autoload اضطراری)، `composer.lock` و
   `tests/` را به production می‌فرستد.
2. **تعارض symbol بین-پلاگینی** — وردپرس پلاگین‌ها را بر اساس ترتیب الفبایی
   پوشه‌ها لود می‌کند؛ اگر پلاگینی با `class_alias` نام کلاس قدیمی را اشغال کند و
   پلاگین دیگری همان کلاس را top-level declare کند، فعال‌سازی با
   «Plugin could not be activated because it triggered a fatal error» شکست
   می‌خورد (گاهی فقط یک‌بار، گاهی همیشگی).

### چک‌های ممیزی

| Check                | Severity | شرح                                                                                      |
| -------------------- | -------- | ---------------------------------------------------------------------------------------- |
| `provenance`         | fatal    | `artifact-manifest.json` یا `.dist-built` باید موجود باشد (یعنی خروجی pipeline رسمی است) |
| `dev-tree`           | fatal    | `composer.lock`, `tests/`, `dev/`, `node_modules/`, `.husky/`, … نباید ship شوند         |
| `dev-vendor`         | fatal    | پکیج‌های dev در `vendor/` و autoload `files` اضطراری آن‌ها                               |
| `autoload-integrity` | fatal    | هر مدخل `autoload_files.php` / `autoload.files` باید در درخت موجود باشد                  |
| `scoping`            | fatal    | اگر Strauss پیکربندی شده باشد، `vendor-prefixed/autoload.php` باید موجود باشد            |
| `php-lint`           | fatal    | `php -l` روی همهٔ PHPهای خود آرتیفکت                                                     |
| `coexistence`        | fatal    | تعارض global symbol یا الگوی alias-before-declaration با پلاگین‌های همسایه               |

### اجرای دستی

```bash
node packages/standalone-build/verify-release-artifact.mjs <zip-or-dir> \
  --plugins-dir=/path/to/wp-content/plugins
```

- خروجی غیرصفر = آرتیفکت ممنوع‌الاستقرار است.
- `--allow-unmanifested` فقط برای ممیزی آرتیفکت‌های legacy (بدون manifest) —
  بقیهٔ چک‌ها همچنان برقرارند.
- `--skip-verify` روی deploy فقط با مسئولیت کامل و با ثبت در تیکت انجام شود.

---

## ۸. شواهد انتشار و نگهداری آرتیفکت بر اساس Digest

نام فایل‌های راحت (`<slug>.zip`، `<slug>-profile-s.zip`) فقط alias هستند و هیچ تضمین پروفایل یا rollback با خود حمل نمی‌کنند. هویت واقعی آرتیفکت، digest آن است:

1. **مانیفست آرتیفکت** (`artifact-manifest.json` داخل ZIP) اکنون tuple مؤثر قابلیت‌ها (`capabilities`)، `planFingerprint`، `capabilityTag`، هدف PHP واقعی (`phpTarget`) و شواهد toolchain شامل `kitRevision`/`kitDirty` و `targetEvidence` (نسخهٔ مفسر حل‌شده و حالت `exact-target`/`host-only`) را ثبت می‌کند. آرتیفکت‌های قدیمی بدون این فیلدها با مسیر اعتبارسنجی legacy خوانده می‌شوند و «تأییدنشده» محسوب می‌شوند، نه اثبات‌شده.
2. **رسی دیپلوی** فیلدهای `planFingerprint` و `predecessorZipSha256` (digest آرتیفکت قبلی که این انتشار جایگزین کرده) را ثبت می‌کند. دریل rollback باید predecessor را با digest تأیید کند؛ اگر بایت‌های آن digest در دسترس نیست، rollback یک گلوگاه واقعی است و باید پیش از انتشار حل شود.
3. **نگهداری:** بایت‌های تأییدشده هنگام commit در `dist/releases/<sha256>.zip` به‌صورت immutable نگه داشته می‌شوند تا مرجع rollback همیشه بر اساس digest قابل بازیابی باشد.
4. **Mirror:** همگام‌سازی با deploy-artifacts فقط برای digest های commit‌شده انجام می‌شود. mismatchها در `dist/.mirror-mismatches.json` به‌صورت پایدار ثبت می‌شوند (کار تحویلِ قابل تلاش مجدد)، نه فقط در لاگ ترمینال.

---

## ۹. سابقهٔ اصلاحات شناخته‌شده (عدم تکرار)

- نشت کشف launcher و تست flaky مربوط به timing در سوابق انتشار ثبت شده‌اند؛ اصلاح تکراری برای آن‌ها انجام ندهید مگر رگرسیون جدیدی با شاهد تازه دیده شود.
- تاریخچهٔ حملات transform (Tickets/DRM) در اسناد postmortem مربوطه است؛ این SOP فقط قرارداد جاری را بیان می‌کند.

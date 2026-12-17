'use strict';
/* =========================================================
   МОДУЛЬ ОТПРАВКИ ЭЛЕКТРОННЫХ ПИСЕМ

   Этот файл отвечает только за доставку письма. Он не создаёт пользователя
   и не проверяет код — это делает server.js. Сервер передаёт сюда адрес,
   шестизначный код и назначение письма, а модуль отправляет сообщение через SMTP.

   Используется SMTP Gmail (smtp.gmail.com, порт 465, TLS). Для Gmail нужен
   пароль приложения, а не обычный пароль от аккаунта Google.

   Отправка выполняется сервером сайта автоматически. Gmail-плагин ChatGPT
   не используется как транспорт: он отправляет отдельные письма из чата,
   но не может принимать запросы от посетителей сайта.

   Отправка писем без внешних библиотек (SMTP поверх TLS, порт 465).

   Настройка через переменные окружения:
     SMTP_HOST   например smtp.gmail.com или smtp.mail.ru
     SMTP_PORT   465 (по умолчанию)
     SMTP_USER   логин (обычно полный адрес почты)
     SMTP_PASS   пароль ПРИЛОЖЕНИЯ (не обычный пароль от почты)
     SMTP_FROM   адрес отправителя (по умолчанию = SMTP_USER)

   Если SMTP_HOST не задан — «режим разработки»: письмо не уходит,
   а код подтверждения печатается в консоль сервера.
   ========================================================= */
// net/tls нужны для прямого SMTP-соединения, os — для приветствия EHLO.
const net = require('node:net');
const tls = require('node:tls');
const os = require('node:os');

// Читаем настройки из переменных окружения, чтобы пароль не лежал в исходниках.
const cfg = () => ({
  host: process.env.SMTP_HOST || '',
  port: Number(process.env.SMTP_PORT) || 465,
  user: process.env.SMTP_USER || '',
  pass: process.env.SMTP_PASS || '',
  from: process.env.SMTP_FROM || process.env.SMTP_USER || '',
  secure: process.env.SMTP_SECURE !== '0'      // '0' — без шифрования, только для локальных тестов
});

const isConfigured = () => !!cfg().host;
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

// Собираем письмо в MIME-формате и кодируем кириллицу в Base64.
function buildMessage({ from, to, subject, text }) {
  const body = b64(text).match(/.{1,76}/g).join('\r\n');
  return [
    `From: ${header('Сборка')} <${from}>`,
    `To: <${to}>`,
    `Subject: ${header(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body
  ].join('\r\n');
}

/**
 * Открывает защищённое SMTP-соединение, проходит авторизацию и отправляет письмо.
 * Команды выполняются последовательно: следующая команда отправляется после ответа сервера.
 * Если Gmail вернул ошибку или не ответил за 20 секунд, Promise завершается ошибкой.
 */
function smtpSend({ to, subject, text }) {
  const c = cfg();
  return new Promise((resolve, reject) => {
    const sock = (c.secure ? tls : net).connect({ host: c.host, port: c.port, servername: c.host });
    let buf = '', waiting = null, done = false;
    const timer = setTimeout(() => fail(new Error('SMTP: превышено время ожидания')), 20000);
    const finish = () => { clearTimeout(timer); sock.destroy(); };
    const fail = (e) => { if (done) return; done = true; finish(); reject(e); };

    sock.setEncoding('utf8');
    sock.on('error', fail);
    sock.on('close', () => fail(new Error('SMTP: соединение закрыто')));
    sock.on('data', (chunk) => {
      buf += chunk;
      // ответ может состоять из нескольких строк «250-...», последняя — «250 ...»
      let m;
      while ((m = buf.match(/^(?:\d{3}-.*\r?\n)*(\d{3}) .*\r?\n/))) {
        const reply = buf.slice(0, m[0].length);
        buf = buf.slice(m[0].length);
        const code = Number(m[1]);
        if (waiting) { const w = waiting; waiting = null; w({ code, reply }); }
      }
    });

    const expect = (ok) => new Promise((res, rej) => {
      waiting = ({ code, reply }) => (ok.includes(code) ? res(reply) : rej(new Error('SMTP: ' + reply.trim())));
    });
    const cmd = async (line, ok) => { const p = expect(ok); sock.write(line + '\r\n'); return p; };

    (async () => {
      await expect([220]);
      await cmd(`EHLO ${os.hostname() || 'localhost'}`, [250]);
      if (c.user) {
        await cmd('AUTH LOGIN', [334]);
        await cmd(b64(c.user), [334]);
        await cmd(b64(c.pass), [235]);
      }
      await cmd(`MAIL FROM:<${c.from}>`, [250]);
      await cmd(`RCPT TO:<${to}>`, [250, 251]);
      await cmd('DATA', [354]);
      await cmd(buildMessage({ from: c.from, to, subject, text }) + '\r\n.', [250]);
      try { sock.write('QUIT\r\n'); } catch { /* не важно */ }
      done = true; finish(); resolve();
    })().catch(fail);
  });
}

/**
 * Публичная функция модуля. Её вызывает server.js после создания кода.
 * purpose определяет текст письма: регистрация или подтверждение входа.
 */
async function sendCode(to, code, purpose) {
  const action = purpose === 'register' ? 'регистрации' : 'входа';
  const text = `Ваш код подтверждения ${action} в «Сборке»: ${code}\n\nКод действует 10 минут. Никому его не сообщайте.\nЕсли это были не вы — просто проигнорируйте письмо.`;
  if (!isConfigured()) {
    console.log(`\n[РЕЖИМ РАЗРАБОТКИ] Письмо не отправлялось (SMTP не настроен). Код для ${to}: ${code}\n`);
    return { dev: true };
  }
  await smtpSend({ to, subject: `Код подтверждения: ${code}`, text });
  return { dev: false };
}

module.exports = { sendCode, isConfigured };

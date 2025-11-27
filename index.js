require('dotenv').config();

const { Telegraf } = require('telegraf');
const { parsePhoneNumberFromString } = require('libphonenumber-js');
const { google } = require('googleapis');
const OpenAI = require('openai');
const fs = require('fs');
const path = require('path');

// Ініціалізація клієнтів
const bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN);
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Налаштування Google Sheets
const SPREADSHEET_ID = process.env.SPREADSHEET_ID;

// Завантаження сервісного акаунту
const SERVICE_ACCOUNT_KEY = require(process.env.SERVICE_ACCOUNT_KEY_PATH);

const auth = new google.auth.GoogleAuth({
  credentials: SERVICE_ACCOUNT_KEY,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });

// Шлях до JSON файлу
const DATA_FILE = path.join(__dirname, 'appeals.json');

// Завантаження даних з JSON
function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    }
  } catch (error) {
    console.error('Помилка завантаження даних:', error);
  }
  return [];
}

// Збереження даних у JSON
function saveData(data) {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
  } catch (error) {
    console.error('Помилка збереження даних:', error);
  }
}

// Генерація унікального ID
function generateId() {
  const data = loadData();
  return data.length > 0 ? Math.max(...data.map(item => item.id)) + 1 : 1;
}

// Функція для перевірки телефону
function extractPhoneNumber(text) {
  // Покращений регулярний вираз з підтримкою дужок
  const phoneRegex = /\+?380?[\s\-]?\(?\d{2,3}\)?[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}|0\d{2}[\s\-]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}|0\d{9}/g;
  const matches = text.match(phoneRegex);
  
  if (matches) {
    for (const match of matches) {
      // Видаляємо всі пробіли, дефіси та дужки перед парсингом
      const cleanedNumber = match.replace(/[\s\-\(\)]/g, '');
      
      // Додаємо +38, якщо номер починається з 0
      const normalizedNumber = cleanedNumber.startsWith('0') 
        ? '+38' + cleanedNumber 
        : cleanedNumber.startsWith('+') 
          ? cleanedNumber 
          : '+' + cleanedNumber;
      
      const phoneNumber = parsePhoneNumberFromString(normalizedNumber, 'UA');
      if (phoneNumber && phoneNumber.isValid()) {
        return phoneNumber.format('E.164');
      }
    }
  }
  return null;
}
// Функція для перевірки email
function extractEmail(text) {
  const emailRegex = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g;
  const matches = text.match(emailRegex);
  
  if (matches) {
    const filteredEmails = matches.filter(email => 
      !email.toLowerCase().includes('iconslog@gmail.com')
    );
    return filteredEmails.length > 0 ? filteredEmails[0] : null;
  }
  return null;
}

// ВИПРАВЛЕНА функція для перевірки телеграм юзера
function extractTelegramUser(text) {
  const userRegex = /@[a-zA-Z0-9_]{1,32}(?![a-zA-Z0-9_.-]*@)/g;
  const matches = text.match(userRegex);
  
  if (matches) {
    // Фільтруємо, щоб уникнути співпадінь з email
    const filteredMatches = matches.filter(match => {
      // Перевіряємо, що це не частина email
      const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
      return !emailRegex.test(text);
    });
    return filteredMatches.length > 0 ? filteredMatches[0] : null;
  }
  return null;
}

// Функція для обробки тексту через AI
async function processMessageWithAI(text) {
  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        {
          role: "system",
          content: `Ти аналізуєш повідомлення про звернення клієнтів. 
          Поверни результат у форматі JSON:
          {
            "name": "ім'я клієнта (якщо є, якщо немає - '-')",
            "phone": "номер телефону (якщо є, якщо немає - '-')", 
            "message": "текст повідомлення (якщо є коментар - лише коментар, якщо немає - текст з виправленою пунктуацією та орфографією)"
          }
          
          Правила:
          - Ім'я шукай у тексті (зазвичай на початку речення або після телефону)
          - Телефон вже буде витягнуто, тому просто перевір його наявність у тексті
          - Якщо є слово "Коментар" або "коментар" - виділи лише текст коментаря
          - Якщо коментаря немає - виправ пунктуацію та орфографію, але нічого не додай
          - Поверни лише JSON без додаткового тексту`
        },
        {
          role: "user",
          content: text
        }
      ],
      max_tokens: 500,
      temperature: 0.1
    });

    const result = response.choices[0].message.content.trim();
    
    try {
      return JSON.parse(result);
    } catch (parseError) {
      console.error('Помилка парсингу JSON від AI:', parseError);
      return {
        name: '-',
        phone: '-',
        message: text
      };
    }
  } catch (error) {
    console.error('Помилка AI обробки:', error);
    return {
      name: '-',
      phone: '-', 
      message: text
    };
  }
}

// Функція для запису в Google Sheets
async function writeToGoogleSheets(appeal) {
  try {
    const values = [
      [
        appeal.id.toString(),
        appeal.client.phone || '-',
        appeal.client.telegramUser || '-', 
        appeal.client.email || '-',
        appeal.client.processedData.name || '-',
        appeal.client.processedData.message || '-',
        appeal.client.originalMessage,
        appeal.authorName,
        appeal.authorUserId,
        new Date().toLocaleString('uk-UA')
      ]
    ];

    await sheets.spreadsheets.values.append({
      spreadsheetId: SPREADSHEET_ID,
      range: 'A1',
      valueInputOption: 'RAW',
      insertDataOption: 'INSERT_ROWS',
      resource: {
        values: values
      }
    });

    console.log('Дані успішно записані в Google Sheets');
    return true;
  } catch (error) {
    console.error('Помилка запису в Google Sheets:', error);
    return false;
  }
}

// Обробка повідомлень у групі
bot.on('message', async (ctx) => {
  if (ctx.chat.type !== 'group' && ctx.chat.type !== 'supergroup') {
    return;
  }

  if (ctx.message.from.is_bot) {
    return;
  }

  const messageText = ctx.message.text || ctx.message.caption || '';
  
  if (!messageText.trim()) {
    return;
  }

  // НОВА ЛОГІКА: Перевірка наявності $ на початку повідомлення
  const hasDollarAtStart = messageText.trimStart().startsWith('$');
  
  // Якщо є $ на початку - видаляємо його для подальшої обробки
  const cleanedMessageText = hasDollarAtStart 
    ? messageText.trimStart().substring(1).trim() 
    : messageText;

  const authorName = ctx.message.from.first_name + (ctx.message.from.last_name ? ' ' + ctx.message.from.last_name : '');
  const authorUserId = ctx.message.from.username ? `@${ctx.message.from.username}` : `id${ctx.message.from.id}`;

  const phone = extractPhoneNumber(cleanedMessageText);
  const email = extractEmail(cleanedMessageText);
  const telegramUser = extractTelegramUser(cleanedMessageText);

  // НОВА ЛОГІКА: Якщо немає $ на початку і немає контактів - вимагаємо додати контакти
  if (!hasDollarAtStart && !phone && !email && !telegramUser) {
    await ctx.reply(
      '⚠️ Недостатньо даних! Будь ласка, додайте якісь контакти клієнта: юзер в телеграмі, номер телефону, емейл.',
      { reply_to_message_id: ctx.message.message_id }
    );
    return;
  }

  // ВАЖЛИВО: Якщо є $ на початку, але немає контактів - все одно продовжуємо обробку
  // Контактні дані будуть записані як "пропуск"

  // Обробка AI для очищеного тексту
  const processedData = await processMessageWithAI(cleanedMessageText);

  const appeal = {
    id: generateId(),
    client: {
      phone: phone || '-',
      email: email || '-',
      telegramUser: telegramUser || '-',
      originalMessage: cleanedMessageText,
      processedData: processedData
    },
    authorName: authorName,
    authorUserId: authorUserId,
    timestamp: new Date().toISOString(),
    isGoogleReview: hasDollarAtStart
  };

  const data = loadData();
  data.push(appeal);
  saveData(data);

  const success = await writeToGoogleSheets(appeal);

  // ПОВІДОМЛЕННЯ ПРО УСПІШНИЙ ЗАПИС
  if (success) {
    const reviewLabel = hasDollarAtStart ? ' (відгук, який не містить контактної інформації клієнта)' : '';
    await ctx.reply(
      `✅ Звернення #${appeal.id}${reviewLabel} успішно записано в таблицю!`,
      { reply_to_message_id: ctx.message.message_id }
    );
  } else {
    await ctx.reply(
      `❌ Помилка запису звернення #${appeal.id}. Спробуйте ще раз.`,
      { reply_to_message_id: ctx.message.message_id }
    );
  }

  console.log(`Звернення #${appeal.id} успішно збережено${hasDollarAtStart ? ' (Google Review)' : ''}`);
});

// Обробка помилок
bot.catch((err, ctx) => {
  console.error(`Помилка для ${ctx.updateType}:`, err);
});

// Запуск бота
console.log('Бот запускається...');
bot.launch().then(() => {
  console.log('Бот успішно запущений!');
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
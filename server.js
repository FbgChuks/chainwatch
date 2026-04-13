require('dotenv').config();

const express = require('express');
const axios = require('axios');
const sqlite3 = require('sqlite3').verbose();
const nodemailer = require('nodemailer');
const path = require('path');
const cron = require('node-cron');
const session = require('express-session');
const app = express();

app.set('view engine', 'ejs');
app.use(express.static('public'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

// Add session middleware
app.use(session({
  secret: 'a86d73dde7ba9a7e5bf386e046b7f0ba25a9d627e8d02863af8e83eeed8790ad',
  resave: false,
  saveUninitialized: true,
  cookie: { maxAge: 1000 * 60 * 60 * 24 }
}));

// Initialize SQLite database
const dbPath = path.join(__dirname, 'wallets.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('DB Error:', err);
  else console.log('Connected to SQLite database');
});

// Create tables
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS wallets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coin TEXT NOT NULL,
      address TEXT NOT NULL,
      label TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(coin, address)
    )
  `);
  
  db.run(`
    CREATE TABLE IF NOT EXISTS balance_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_id INTEGER NOT NULL,
      balance REAL NOT NULL,
      usd_value REAL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_id INTEGER NOT NULL,
      alert_type TEXT NOT NULL,
      threshold REAL,
      enabled BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      email TEXT,
      telegram_id TEXT,
      enabled BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(wallet_id) REFERENCES wallets(id) ON DELETE CASCADE
    )
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS alert_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alert_id INTEGER NOT NULL,
      triggered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      old_value REAL,
      new_value REAL,
      FOREIGN KEY(alert_id) REFERENCES alerts(id) ON DELETE CASCADE
    )
  `);
  
  console.log('✅ Database tables initialized');
});

// Email Configuration
const emailTransporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER || 'your-email@gmail.com',
    pass: process.env.EMAIL_PASSWORD || 'your-app-password'
  }
});

// Crypto APIs
const cryptoAPIs = {
  btc: async (address) => {
    try {
      const res = await axios.get(`https://blockstream.info/api/address/${address}`, { timeout: 10000 });
      const balanceSat = res.data.chain_stats.funded_txo_sum - res.data.chain_stats.spent_txo_sum;
      return balanceSat / 100000000;
    } catch (err) {
      const res = await axios.get(`https://blockchain.info/q/addressbalance/${address}`, { timeout: 10000 });
      return res.data / 100000000;
    }
  },
  eth: async (address) => {
    try {
      const apiKey = process.env.ETHERSCAN_API_KEY || 'YourApiKeyToken';
      const res = await axios.get(`https://api.etherscan.io/api`, {
        params: {
          module: 'account',
          action: 'balance',
          address: address,
          tag: 'latest',
          apikey: apiKey
        },
        timeout: 10000
      });
      return parseInt(res.data.result) / 1e18;
    } catch (err) {
      const res = await axios.get(`https://eth.blockscout.com/api/v2/addresses/${address}`, { timeout: 10000 });
      return res.data.balance / 1e18;
    }
  },
  xrp: async (address) => {
  try {
    // Try different Ripple API endpoints
    const endpoints = [
      `https://api.xrpscan.com/api/v1/account/${address}`,
      `https://s2.ripple.com:51234/`,
      `https://data.ripple.com/v2/accounts/${address}/balances`,
      `https://xrplcluster.com/`
    ];
    
    for (const endpoint of endpoints) {
      try {
        if (endpoint.includes('xrpscan.com')) {
          const res = await axios.get(endpoint, { timeout: 10000 });
          if (res.data.account_data?.Balance) {
            return res.data.account_data.Balance / 1000000;
          }
        } else if (endpoint.includes('ripple.com')) {
          // Try the original approach
          const res = await axios.post('https://s2.ripple.com:51234/', {
            jsonrpc: '2.0',
            id: 1,
            method: 'account_info',
            params: [{ account: address, strict: true, ledger_index: 'current', queue: true }]
          }, { timeout: 10000 });
          
          if (res.data.result.account_data) {
            return res.data.result.account_data.Balance / 1000000;
          }
        }
      } catch (err) {
        console.log(`Failed endpoint ${endpoint}:`, err.message);
        continue;
      }
    }
    throw new Error('All XRP API endpoints failed');
  } catch (err) {
    console.error('XRP balance fetch error:', err.message);
    return null;
  }
},
  bnb: async (address) => {
    try {
      const res = await axios.get(`https://api.bscscan.com/api`, {
        params: {
          module: 'account',
          action: 'balance',
          address: address,
          tag: 'latest',
          apikey: process.env.BSCSCAN_API_KEY || 'YourApiKeyToken'
        },
        timeout: 10000
      });
      return parseInt(res.data.result) / 1e18;
    } catch (err) {
      const res = await axios.post('https://bsc-dataseed1.binance.org/', {
        jsonrpc: '2.0',
        method: 'eth_getBalance',
        params: [address, 'latest'],
        id: 1
      }, { timeout: 10000 });
      return parseInt(res.data.result, 16) / 1e18;
    }
  },
  xlm: async (address) => {
    try {
      const res = await axios.get(`https://horizon.stellar.org/accounts/${address}`, { timeout: 10000 });
      const native = res.data.balances.find(b => b.asset_type === 'native');
      return parseFloat(native?.balance || 0);
    } catch (err) {
      throw new Error('XLM balance fetch failed');
    }
  }
};

// Get current prices
const getPrices = async () => {
  try {
    const res = await axios.get('https://api.coingecko.com/api/v3/simple/price', {
      params: {
        ids: 'bitcoin,ethereum,ripple,stellar,binancecoin',
        vs_currencies: 'usd'
      }
    });
    return {
      btc: res.data.bitcoin.usd,
      eth: res.data.ethereum.usd,
      xrp: res.data.ripple.usd,
      xlm: res.data.stellar.usd,
      bnb: res.data.binancecoin.usd
    };
  } catch (err) {
    console.error('Price fetch error:', err);
    return {};
  }
};

// Get wallet balance with retry
const getBalance = async (coin, address, retries = 3) => {
  for (let i = 0; i < retries; i++) {
    try {
      return await cryptoAPIs[coin.toLowerCase()](address);
    } catch (err) {
      if (i === retries - 1) {
        console.error(`Error fetching ${coin} balance after ${retries} attempts:`, err.message);
        return null;
      }
      await new Promise(resolve => setTimeout(resolve, 1000 * (i + 1)));
    }
  }
};

// Send email alert
const sendEmailAlert = async (email, wallet, oldBalance, newBalance, price) => {
  try {
    const change = newBalance - oldBalance;
    const changePercent = oldBalance > 0 ? ((change / oldBalance) * 100).toFixed(2) : 'N/A';
    const direction = change >= 0 ? '📈 Increased' : '📉 Decreased';
    
    await emailTransporter.sendMail({
      from: process.env.EMAIL_USER || 'chainwatch@example.com',
      to: email,
      subject: `🚨 ChainWatch Alert: ${wallet.coin} Balance ${change >= 0 ? 'Increased' : 'Decreased'}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; text-align: center; color: white;">
            <h1 style="margin: 0;">🔔 ChainWatch Alert</h1>
            <p style="opacity: 0.9;">Real-time wallet monitoring</p>
          </div>
          
          <div style="padding: 30px; border: 1px solid #e0e0e0; border-top: none;">
            <h2 style="color: #333;">${direction}: ${wallet.label}</h2>
            
            <table style="width: 100%; border-collapse: collapse; margin: 20px 0;">
              <tr style="background-color: #f8f9fa;">
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Wallet Label</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6;">${wallet.label}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Cryptocurrency</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6;">${wallet.coin}</td>
              </tr>
              <tr style="background-color: #f8f9fa;">
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Address</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6; font-family: monospace; font-size: 12px;">${wallet.address}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Previous Balance</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6;">${oldBalance.toFixed(8)} ${wallet.coin}</td>
              </tr>
              <tr style="background-color: #f8f9fa;">
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Current Balance</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6; font-weight: bold; color: ${change >= 0 ? '#28a745' : '#dc3545'};">${newBalance.toFixed(8)} ${wallet.coin}</td>
              </tr>
              <tr>
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Change Amount</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6; color: ${change >= 0 ? '#28a745' : '#dc3545'};">${change >= 0 ? '+' : ''}${change.toFixed(8)} ${wallet.coin}</td>
              </tr>
              <tr style="background-color: #f8f9fa;">
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Change Percentage</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6; color: ${change >= 0 ? '#28a745' : '#dc3545'};">${changePercent}%</td>
              </tr>
              <tr>
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Current Price</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6;">$${price.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 6})}</td>
              </tr>
              <tr style="background-color: #f8f9fa;">
                <td style="padding: 10px; border: 1px solid #dee2e6;"><strong>Current Value</strong></td>
                <td style="padding: 10px; border: 1px solid #dee2e6; font-weight: bold;">$${(newBalance * price).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}</td>
              </tr>
            </table>
          </div>
        </div>
      `
    });
    console.log(`✅ Email alert sent to ${email}`);
    return true;
  } catch (err) {
    console.error('❌ Email send error:', err.message);
    return false;
  }
};

// Send Telegram alert
const sendTelegramAlert = async (telegramId, wallet, oldBalance, newBalance, price) => {
  try {
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      console.warn('⚠️ Telegram bot token not configured');
      return false;
    }

    const change = newBalance - oldBalance;
    const changePercent = oldBalance > 0 ? ((change / oldBalance) * 100).toFixed(2) : 'N/A';
    const direction = change >= 0 ? '📈 Increased' : '📉 Decreased';
    const arrow = change >= 0 ? '↗️' : '↘️';
    
    const message = `
🚨 *ChainWatch Alert* ${arrow}

*${direction}*

💼 *Wallet:* ${wallet.label}
🪙 *Coin:* ${wallet.coin}

📊 *Previous Balance:* ${oldBalance.toFixed(8)} ${wallet.coin}
📈 *Current Balance:* ${newBalance.toFixed(8)} ${wallet.coin}
💰 *Change:* ${change >= 0 ? '+' : ''}${change.toFixed(8)} ${wallet.coin} (${changePercent}%)

💵 *Current Price:* $${price.toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 6})}
🏦 *Current Value:* $${(newBalance * price).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2})}
`;

    await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      chat_id: telegramId,
      text: message,
      parse_mode: 'Markdown',
      disable_web_page_preview: true
    }, { timeout: 10000 });

    console.log(`✅ Telegram alert sent to ${telegramId}`);
    return true;
  } catch (err) {
    console.error('❌ Telegram alert error:', err.response?.data?.description || err.message);
    return false;
  }
};

// Check balance changes and trigger alerts
const checkAlerts = async (wallet, newBalance, prices) => {
  try {
    const histResult = await new Promise((resolve, reject) => {
      db.all(
        'SELECT balance FROM balance_history WHERE wallet_id = ? ORDER BY timestamp DESC LIMIT 2',
        [wallet.id],
        (err, rows) => err ? reject(err) : resolve(rows || [])
      );
    });

    if (histResult.length < 2) {
      console.log(`📝 Not enough history for wallet ${wallet.id}, skipping alert check`);
      return;
    }

    // Get the PREVIOUS balance (second most recent, not the one we just saved)
    const oldBalance = histResult[1].balance;
    const price = prices[wallet.coin.toLowerCase()] || 0;
    const changeAmount = newBalance - oldBalance;
    const changePercent = oldBalance > 0 ? Math.abs(changeAmount / oldBalance * 100) : 0;

    console.log(`💰 Wallet ${wallet.id} (${wallet.coin}): ${oldBalance} → ${newBalance} (${changePercent.toFixed(2)}% change)`);

    const alertsResult = await new Promise((resolve, reject) => {
      db.all(
        'SELECT * FROM alerts WHERE wallet_id = ? AND enabled = 1',
        [wallet.id],
        (err, rows) => err ? reject(err) : resolve(rows || [])
      );
    });

    const notifResult = await new Promise((resolve, reject) => {
      db.all(
        'SELECT * FROM notifications WHERE wallet_id = ? AND enabled = 1',
        [wallet.id],
        (err, rows) => err ? reject(err) : resolve(rows || [])
      );
    });

    const alerts = alertsResult;
    const notifications = notifResult;

    console.log(`📋 Wallet ${wallet.id}: ${alerts.length} alert(s), ${notifications.length} notification(s)`);

    if (alerts.length === 0) {
      console.log(`⚠️ No alerts configured for wallet ${wallet.id}`);
      return;
    }

    if (notifications.length === 0) {
      console.log(`⚠️ No notifications configured for wallet ${wallet.id}`);
      return;
    }

    for (const alert of alerts) {
      let shouldTrigger = false;
      let triggerReason = '';

      switch (alert.alert_type) {
        case 'balance_change':
          shouldTrigger = alert.threshold && changePercent >= alert.threshold;
          triggerReason = `Balance changed ${changePercent.toFixed(2)}% (threshold: ${alert.threshold}%)`;
          break;
        case 'balance_increase':
          shouldTrigger = changeAmount > 0;
          triggerReason = `Balance increased by ${changeAmount.toFixed(8)} ${wallet.coin}`;
          break;
        case 'balance_decrease':
          shouldTrigger = changeAmount < 0;
          triggerReason = `Balance decreased by ${Math.abs(changeAmount).toFixed(8)} ${wallet.coin}`;
          break;
      }

      if (shouldTrigger) {
        console.log(`🚨 ALERT TRIGGERED for wallet ${wallet.id}: ${alert.alert_type} - ${triggerReason}`);

        await new Promise((resolve, reject) => {
          db.run(
            'INSERT INTO alert_history (alert_id, old_value, new_value) VALUES (?, ?, ?)',
            [alert.id, oldBalance, newBalance],
            (err) => err ? reject(err) : resolve()
          );
        });

        console.log(`✅ Alert logged to history`);

        let emailsSent = 0;
        let telegramsSent = 0;

        for (const notif of notifications) {
          if (notif.email && notif.email.trim()) {
            console.log(`📧 Sending email to ${notif.email}...`);
            const emailResult = await sendEmailAlert(notif.email, wallet, oldBalance, newBalance, price);
            if (emailResult) emailsSent++;
          }
          if (notif.telegram_id && notif.telegram_id.trim()) {
            console.log(`📱 Sending Telegram to ${notif.telegram_id}...`);
            const telegramResult = await sendTelegramAlert(notif.telegram_id, wallet, oldBalance, newBalance, price);
            if (telegramResult) telegramsSent++;
          }
        }

        console.log(`✅ Notifications sent: ${emailsSent} email(s), ${telegramsSent} Telegram(s)`);
      }
    }
  } catch (err) {
    console.error(`❌ Alert check error for wallet ${wallet.id}:`, err);
  }
};

// Database helpers
const getWallets = () => {
  return new Promise((resolve, reject) => {
    db.all('SELECT * FROM wallets ORDER BY created_at DESC', (err, rows) => {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
};

const addWallet = (coin, address, label) => {
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO wallets (coin, address, label) VALUES (?, ?, ?)',
      [coin.toUpperCase(), address, label || `${coin.substring(0, 3)}...${address.substring(address.length - 6)}`],
      function(err) {
        if (err) {
          if (err.message.includes('UNIQUE constraint failed')) {
            reject(new Error('This wallet address is already being tracked'));
          } else {
            reject(err);
          }
        } else {
          resolve(this.lastID);
        }
      }
    );
  });
};

const removeWallet = (id) => {
  return new Promise((resolve, reject) => {
    db.run('DELETE FROM wallets WHERE id = ?', [id], (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
};

const saveBalanceHistory = (walletId, balance, usdValue) => {
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO balance_history (wallet_id, balance, usd_value) VALUES (?, ?, ?)',
      [walletId, balance, usdValue],
      (err) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
};

const getBalanceHistory = (walletId, days = 7) => {
  return new Promise((resolve, reject) => {
    db.all(
      `SELECT balance, usd_value, timestamp FROM balance_history 
       WHERE wallet_id = ? AND timestamp > datetime('now', '-' || ? || ' days')
       ORDER BY timestamp ASC`,
      [walletId, days],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
};

const addAlert = (walletId, alertType, threshold) => {
  return new Promise((resolve, reject) => {
    db.run(
      'INSERT INTO alerts (wallet_id, alert_type, threshold) VALUES (?, ?, ?)',
      [walletId, alertType, threshold || null],
      function(err) {
        if (err) reject(err);
        else resolve(this.lastID);
      }
    );
  });
};

const addNotification = (walletId, type, value) => {
  return new Promise((resolve, reject) => {
    db.run(
      `INSERT INTO notifications (wallet_id, type, ${type === 'email' ? 'email' : 'telegram_id'}) 
       VALUES (?, ?, ?)`,
      [walletId, type, value],
      function(err) {
        if (err) reject(err);
        else resolve(this.lastID);
      }
    );
  });
};

const getWalletAlerts = (walletId) => {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT * FROM alerts WHERE wallet_id = ? ORDER BY created_at DESC',
      [walletId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
};

const getWalletNotifications = (walletId) => {
  return new Promise((resolve, reject) => {
    db.all(
      'SELECT * FROM notifications WHERE wallet_id = ? ORDER BY created_at DESC',
      [walletId],
      (err, rows) => {
        if (err) reject(err);
        else resolve(rows || []);
      }
    );
  });
};

// Auto-check wallets every 5 minutes
cron.schedule('*/5 * * * *', async () => {
  console.log('🔄 Running scheduled wallet check...');
  try {
    const wallets = await getWallets();
    const prices = await getPrices();
    
    for (const wallet of wallets) {
      try {
        const balance = await getBalance(wallet.coin, wallet.address);
        if (balance !== null) {
          const price = prices[wallet.coin.toLowerCase()] || 0;
          const usdValue = balance * price;
          await saveBalanceHistory(wallet.id, balance, usdValue);
          await checkAlerts(wallet, balance, prices);
        }
      } catch (err) {
        console.error(`Error checking wallet ${wallet.id}:`, err.message);
      }
    }
    console.log('✅ Scheduled check completed');
  } catch (err) {
    console.error('❌ Scheduled check failed:', err);
  }
});
// Keep-alive ping (add after your cron job)
const APP_URL = process.env.APP_URL;
if (APP_URL) {
  cron.schedule('*/10 * * * *', async () => {
    try {
      await axios.get(`${APP_URL}/api/wallets`);
      console.log('🏓 Keep-alive ping sent');
    } catch (e) {}
  });
}

// Routes
app.get('/', async (req, res) => {
  try {
    const prices = await getPrices();
    const dbWallets = await getWallets();
    
    const wallets = await Promise.all(
      dbWallets.map(async (w) => {
        try {
          const balance = await getBalance(w.coin, w.address);
          const price = prices[w.coin.toLowerCase()] || 0;
          const usdValue = balance !== null ? balance * price : 0;
          
          if (balance !== null) {
            await saveBalanceHistory(w.id, balance, usdValue);
            await checkAlerts(w, balance, prices);
          }
          
          const history = await getBalanceHistory(w.id);
          const alerts = await getWalletAlerts(w.id);
          const notifications = await getWalletNotifications(w.id);
          
          return {
            id: w.id,
            coin: w.coin,
            address: w.address,
            label: w.label,
            balance: balance !== null ? balance.toFixed(8) : 'Error',
            price: price,
            value: usdValue.toFixed(2),
            history: history,
            alerts: alerts,
            notifications: notifications,
            status: balance !== null ? 'online' : 'error'
          };
        } catch (err) {
          console.error(`Error processing wallet ${w.id}:`, err);
          return {
            id: w.id,
            coin: w.coin,
            address: w.address,
            label: w.label,
            balance: 'Error',
            price: 0,
            value: '0.00',
            history: [],
            alerts: [],
            notifications: [],
            status: 'error'
          };
        }
      })
    );
    
    const totalValue = wallets.reduce((sum, w) => sum + parseFloat(w.value || 0), 0);
    
    res.render('index', { 
      wallets, 
      prices,
      totalValue: totalValue.toFixed(2),
      supportedCoins: ['BTC', 'ETH', 'XRP', 'BNB', 'XLM'],
      success: req.session.success,
      error: req.session.error
    });
    
    delete req.session.success;
    delete req.session.error;
  } catch (err) {
    console.error('❌ Route error:', err);
    res.render('index', { 
      wallets: [], 
      prices: {}, 
      totalValue: '0.00',
      supportedCoins: ['BTC', 'ETH', 'XRP', 'BNB', 'XLM'],
      success: null,
      error: 'Error loading page'
    });
  }
});

app.post('/add-wallet', async (req, res) => {
  try {
    const { coin, address, label } = req.body;
    if (coin && address) {
      await addWallet(coin, address, label);
      req.session.success = 'Wallet added successfully!';
    }
    res.redirect('/');
  } catch (err) {
    console.error('❌ Add wallet error:', err);
    req.session.error = err.message || 'Error adding wallet';
    res.redirect('/');
  }
});

app.post('/remove-wallet', async (req, res) => {
  try {
    const { id } = req.body;
    if (id) {
      await removeWallet(id);
      req.session.success = 'Wallet removed successfully!';
    }
    res.redirect('/');
  } catch (err) {
    console.error('❌ Remove wallet error:', err);
    req.session.error = 'Error removing wallet';
    res.redirect('/');
  }
});

app.post('/add-alert', async (req, res) => {
  try {
    const { wallet_id, alert_type, threshold } = req.body;
    if (wallet_id && alert_type) {
      await addAlert(wallet_id, alert_type, threshold);
      req.session.success = `Alert (${alert_type}) added successfully!`;
      console.log(`✅ Added ${alert_type} alert for wallet ${wallet_id}${threshold ? ` with threshold ${threshold}%` : ''}`);
    }
    res.redirect('/');
  } catch (err) {
    console.error('❌ Add alert error:', err);
    req.session.error = 'Error adding alert';
    res.redirect('/');
  }
});

app.post('/add-notification', async (req, res) => {
  try {
    const { wallet_id, type, value } = req.body;
    if (wallet_id && type && value) {
      await addNotification(wallet_id, type, value);
      req.session.success = `${type.charAt(0).toUpperCase() + type.slice(1)} notification added!`;
      console.log(`✅ Added ${type} notification for wallet ${wallet_id}: ${value}`);
    }
    res.redirect('/');
  } catch (err) {
    console.error('❌ Add notification error:', err);
    req.session.error = 'Error adding notification';
    res.redirect('/');
  }
});

// Test endpoint - artificially trigger alerts
app.get('/api/test-alert/:walletId/:newBalance', async (req, res) => {
  try {
    const { walletId, newBalance } = req.params;
    const balance = parseFloat(newBalance);
    
    if (isNaN(balance)) {
      return res.json({ success: false, error: 'Invalid balance' });
    }
    
    const wallet = await new Promise((resolve, reject) => {
      db.get('SELECT * FROM wallets WHERE id = ?', [walletId], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });
    
    if (!wallet) {
      return res.json({ success: false, error: 'Wallet not found' });
    }
    
    // Save the fake balance to history
    const prices = await getPrices();
    const price = prices[wallet.coin.toLowerCase()] || 0;
    const usdValue = balance * price;
    await saveBalanceHistory(wallet.id, balance, usdValue);
    
    // Trigger alerts
    await checkAlerts(wallet, balance, prices);
    
    console.log(`✅ TEST: Artificially set wallet ${wallet.id} to ${balance} ${wallet.coin}`);
    
    res.json({ 
      success: true, 
      message: `Test alert triggered for wallet ${wallet.label}. Check console and Telegram!`,
      wallet: wallet.label,
      new_balance: balance,
      coin: wallet.coin
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Debug endpoint
app.get('/api/debug', async (req, res) => {
  try {
    const wallets = await getWallets();
    const debugInfo = await Promise.all(
      wallets.map(async (w) => {
        const alerts = await getWalletAlerts(w.id);
        const notifications = await getWalletNotifications(w.id);
        const histResult = await new Promise((resolve, reject) => {
          db.all(
            'SELECT balance FROM balance_history WHERE wallet_id = ? ORDER BY timestamp DESC LIMIT 2',
            [w.id],
            (err, rows) => err ? reject(err) : resolve(rows || [])
          );
        });
        
        return {
          wallet_id: w.id,
          coin: w.coin,
          label: w.label,
          alerts: alerts.map(a => ({ id: a.id, type: a.alert_type, threshold: a.threshold, enabled: a.enabled })),
          notifications: notifications.map(n => ({ id: n.id, type: n.type, email: n.email, telegram_id: n.telegram_id, enabled: n.enabled })),
          balance_history_count: histResult.length,
          last_balances: histResult.map(h => h.balance)
        };
      })
    );
    
    res.json({
      success: true,
      debug: debugInfo,
      email_configured: !!process.env.EMAIL_USER,
      telegram_configured: !!process.env.TELEGRAM_BOT_TOKEN
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// API endpoints
app.get('/api/wallets', async (req, res) => {
  try {
    const wallets = await getWallets();
    res.json({ success: true, wallets });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.get('/api/wallet/:id', async (req, res) => {
  try {
    const wallet = await new Promise((resolve, reject) => {
      db.get('SELECT * FROM wallets WHERE id = ?', [req.params.id], (err, row) => {
        if (err) reject(err);
        else resolve(row);
      });
    });

    if (!wallet) return res.json({ success: false, error: 'Wallet not found' });

    const balance = await getBalance(wallet.coin, wallet.address);
    const prices = await getPrices();
    const price = prices[wallet.coin.toLowerCase()] || 0;
    const usdValue = balance !== null ? balance * price : 0;
    const history = await getBalanceHistory(wallet.id);
    const alerts = await getWalletAlerts(wallet.id);
    const notifications = await getWalletNotifications(wallet.id);

    res.json({
      success: true,
      wallet: {
        ...wallet,
        balance: balance !== null ? balance.toFixed(8) : null,
        price: price,
        usd_value: usdValue.toFixed(2),
        history: history,
        alerts: alerts,
        notifications: notifications
      }
    });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

app.all('/api/refresh', async (req, res) => {
  try {
    const prices = await getPrices();
    const wallets = await getWallets();
    
    const updates = await Promise.all(
      wallets.map(async (w) => {
        const balance = await getBalance(w.coin, w.address);
        if (balance !== null) {
          const price = prices[w.coin.toLowerCase()] || 0;
          const usdValue = balance * price;
          await saveBalanceHistory(w.id, balance, usdValue);
          await checkAlerts(w, balance, prices);
          return { id: w.id, success: true };
        }
        return { id: w.id, success: false };
      })
    );
    
    res.json({ success: true, updates, timestamp: new Date().toISOString() });
  } catch (err) {
    res.json({ success: false, error: err.message });
  }
});

// Telegram webhook
app.post('/telegram-webhook', express.json(), async (req, res) => {
  try {
    const message = req.body.message || req.body.callback_query?.message;
    if (!message) {
      return res.json({ ok: true });
    }

    const chatId = message.chat.id;
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    
    if (!botToken) {
      return res.json({ ok: false, error: 'Bot token not configured' });
    }

    const text = message.text || '';
    
    if (text === '/start') {
      await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        chat_id: chatId,
        text: `🤖 *Welcome to ChainWatch Bot!*\n\nYour Chat ID: \`${chatId}\`\n\nCopy this ID and add it to your wallet notifications in ChainWatch.\n\n📊 *Commands:*\n/start - Show this message\n/help - Show help\n/id - Get your chat ID`,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[
            { text: '📱 Open ChainWatch', url: process.env.APP_URL || 'http://localhost:3000' }
          ]]
        } 
      });
    } else if (text === '/help') {
      await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        chat_id: chatId,
        text: `🆘 *ChainWatch Help*\n\n1. Add your wallet addresses to ChainWatch\n2. Set up alerts for balance changes\n3. Add this chat ID to receive notifications\n4. You'll receive alerts when:\n   • Balance changes significantly\n   • Balance increases/decreases\n   • Price thresholds are crossed\n\nChat ID: \`${chatId}\``,
        parse_mode: 'Markdown'
      });
    } else if (text === '/id') {
      await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        chat_id: chatId,
        text: `🆔 Your Chat ID: \`${chatId}\`\n\nUse this ID in ChainWatch to receive notifications.`,
        parse_mode: 'Markdown'
      });
    }

    res.json({ ok: true });
  } catch (err) {
    console.error('❌ Webhook error:', err);
    res.json({ ok: false, error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Wallet watcher running on http://localhost:${PORT}`));
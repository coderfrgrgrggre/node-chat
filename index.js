const express = require('express');
const session = require('express-session');
const fs = require('fs');
const path = require('path');
const app = express();
const http = require('http').createServer(app);
const io = require('socket.io')(http);
const multer = require('multer');

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static('public'));

app.use(session({
  secret: 'supersecret',
  resave: false,
  saveUninitialized: true,
}));

// Upload ayarları
const storage = multer.diskStorage({
  destination: './public/uploads',
  filename: (req, file, cb) => {
    cb(null, Date.now() + path.extname(file.originalname));
  }
});
const upload = multer({ storage });

// Kullanıcı verileri
let users = {};
const usersFile = 'users.json';
if (fs.existsSync(usersFile)) {
  users = JSON.parse(fs.readFileSync(usersFile, 'utf8') || '{}');
}

let bannedIPs = [];
let connectedUsers = {};
let messagesHistory = [];
let dmHistory = {};
let yavasMod = false;
let lastMessageTime = {};

// Sayfalar
app.get('/', (req, res) => res.redirect('/login'));
app.get('/register', (req, res) => res.sendFile(path.join(__dirname, 'public/register.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public/login.html')));
app.get('/chat', (req, res) => {
  if (!req.session.user) return res.redirect('/login');
  res.sendFile(path.join(__dirname, 'public/chat.html'));
});

// Kayıt / login
app.post('/register', (req, res) => {
  const { username, password } = req.body;
  if (users[username]) return res.send('Bu kullanıcı zaten var!');
  users[username] = { password };
  fs.writeFileSync(usersFile, JSON.stringify(users));
  res.redirect('/login');
});

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  if (!users[username] || users[username].password !== password) return res.send('Kullanıcı adı veya şifre yanlış!');
  req.session.user = username;
  res.redirect('/chat');
});

// Resim yükleme
app.post('/upload', upload.single('image'), (req, res) => {
  const imgUrl = '/uploads/' + req.file.filename;
  io.emit('chat image', { user: req.body.user, img: imgUrl });
  res.sendStatus(200);
});

// Socket.io
io.on('connection', socket => {
  const ip = socket.handshake.address;

  if (bannedIPs.includes(ip)) {
    socket.emit('banned');
    return socket.disconnect();
  }

  socket.on('registerUser', username => {
    connectedUsers[socket.id] = { username, ip };

    // Eski mesajları gönder
    messagesHistory.forEach(msg => socket.emit('chat message', msg));
    updateUserList();
  });

  socket.on('chat message', msg => {
    const user = connectedUsers[socket.id];
    if (!user) return;

    if (yavasMod) {
      const now = Date.now();
      if (lastMessageTime[user.ip] && now - lastMessageTime[user.ip] < 3000) return;
      lastMessageTime[user.ip] = now;
    }

    if (msg.startsWith('/')) {
      handleCommand(user, msg, socket);
      return;
    }

    const messageObj = { user: user.username, text: msg, id: Date.now() };
    messagesHistory.push(messageObj);
    io.emit('chat message', messageObj);
  });

  socket.on('dm', data => {
    const { toUser, text } = data;
    const fromUser = connectedUsers[socket.id].username;
    const key = [fromUser, toUser].sort().join('|');

    if (!dmHistory[key]) dmHistory[key] = [];
    const msgObj = { user: fromUser, text };
    dmHistory[key].push(msgObj);

    const targetSocketId = Object.keys(connectedUsers).find(k => connectedUsers[k].username === toUser);
    if (targetSocketId) io.to(targetSocketId).emit('dm', msgObj);
    socket.emit('dm', msgObj);
  });

  socket.on('fetch dm', toUser => {
    const fromUser = connectedUsers[socket.id].username;
    const key = [fromUser, toUser].sort().join('|');
    if (dmHistory[key]) dmHistory[key].forEach(msg => socket.emit('dm', msg));
  });

  socket.on('fetch general', () => {
    messagesHistory.forEach(msg => socket.emit('chat message', msg));
  });

  socket.on('edit message', data => {
    const { messageId, newText } = data;
    const msg = messagesHistory.find(m => m.id === messageId && m.user === connectedUsers[socket.id].username);
    if (msg) {
      msg.text = newText;
      io.emit('edit message', msg);
    }
  });

  socket.on('delete message', messageId => {
    const msgIndex = messagesHistory.findIndex(m => m.id === messageId && m.user === connectedUsers[socket.id].username);
    if (msgIndex !== -1) {
      messagesHistory.splice(msgIndex, 1);
      io.emit('delete message', messageId);
    }
  });

  socket.on('disconnect', () => {
    delete connectedUsers[socket.id];
    updateUserList();
  });

  function updateUserList() {
    const userList = Object.values(connectedUsers).map(u => u.username);
    io.emit('user list', userList);
  }

  function handleCommand(user, msg, socket) {
    const args = msg.split(' ');
    switch(args[0]){
      case '/ban':
        if(args[1]){
          const target = Object.values(connectedUsers).find(u => u.username === args[1]);
          if(target){
            bannedIPs.push(target.ip);
            const targetSocketId = Object.keys(connectedUsers).find(k => connectedUsers[k] === target);
            io.to(targetSocketId).disconnect();
            socket.emit('system message', `${args[1]} banlandı!`);
          }
        }
        break;
      case '/unban':
        if(args[1]){
          bannedIPs = bannedIPs.filter(ip => ip !== args[1]);
          socket.emit('system message', `${args[1]} ban kaldırıldı!`);
        }
        break;
      case '/clear':
        messagesHistory = [];
        io.emit('clear chat');
        break;
      case '/yavasmod':
        yavasMod = !yavasMod;
        io.emit('system message', `Yavaş mod ${yavasMod ? 'aktif' : 'pasif'}!`);
        break;
      case '/duyuru':
        const announcement = args.slice(1).join(' ');
        io.emit('admin announcement', announcement);
        break;
    }
  }
});

// LAN IP üzerinden dinleme
const PORT = 3000;
http.listen(PORT, '0.0.0.0', () => {
  console.log(`Server yerel ağda çalışıyor: http://${getLocalIP()}:${PORT}/chat`);
});

function getLocalIP() {
  const os = require('os');
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return 'localhost';
}

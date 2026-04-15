const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const LOG_DIR = './logs';
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR);

app.use(express.static('public'));

// 実験設定と状態の管理
const experiments = {};

/**
 * 【対照実験用メッセージ辞書】
 * 意味・情報量・句読点を完全に一致させ、スタイルのみを操作
 */
const botInterventions = [
    {
        category: "ELICIT_OPINION",
        polite: "なるほど、わかりました。それについてお二人はどう考えますか。",
        casual: "なるほど、わかった。それについて二人はどう思う。",
        kansai: "なるほど、わかった。それについて二人はどない思う。"
    },
    {
        category: "PROMPT_ELABORATION",
        polite: "今の話は興味深いです。もう少し詳しく教えてもらえますか。",
        casual: "今の話はおもしろいね。もう少し詳しく教えてくれる。",
        kansai: "今の話はおもろいな。もうちょい詳しく教えてくれる。"
    },
    {
        category: "PERSPECTIVE_SHIFT",
        polite: "ただいまの点について、別の視点からはどのように見えますか。",
        casual: "今の点について、別の視点からはどんなふうに見える。",
        kansai: "今の点について、別の見方やったらどんな風に見える。"
    }
];

// CSVエスケープ処理
function escapeCSV(val) {
    if (val === null || val === undefined) return '';
    let str = String(val);
    if (/[",\n\r]/.test(str)) {
        str = '"' + str.replace(/"/g, '""') + '"';
    }
    return str;
}

// ログ記録 (CSV & JSON)
function writeLog(roomId, logData) {
    const csvPath = path.join(LOG_DIR, `log_${roomId}.csv`);
    const jsonPath = path.join(LOG_DIR, `log_${roomId}.json`);

    if (!fs.existsSync(csvPath)) {
        fs.writeFileSync(csvPath, Object.keys(logData).join(',') + '\n');
    }
    fs.appendFileSync(csvPath, Object.values(logData).map(escapeCSV).join(',') + '\n');
    fs.appendFileSync(jsonPath, JSON.stringify(logData) + '\n');
}

io.on('connection', (socket) => {
    // 実験作成
    socket.on('create_experiment', (data) => {
        const roomId = uuidv4().substring(0, 8);
        const nowISO = new Date().toISOString();
        
        experiments[roomId] = {
            roomId,
            condition: data.botConfig, // none, polite, casual, kansai
            X: parseInt(data.stagnationX),
            N: parseInt(data.limitN),
            C: parseInt(data.cooldownC),
            protocol: data.protocol,
            p1Name: data.p1Name,
            p2Name: data.p2Name,
            startTime: Date.now(),
            messageSeq: 0,
            lastMsgTime: Date.now(),
            lastHumanMsgTime: Date.now(),
            interventionCount: 0,
            lastInterventionTime: 0,
            stagnationTimer: null
        };

        // 開始メタデータの記録
        writeLog(roomId, {
            experimentId: roomId,
            condition: data.botConfig,
            timestamp: nowISO,
            senderType: 'system',
            senderId: 'system',
            senderName: 'SYSTEM',
            messageText: `START_EXP: X=${data.stagnationX} N=${data.limitN} C=${data.cooldownC}`,
            messageSeq: 0,
            timeSinceLastHumanMsgMs: 0,
            timeSinceLastMsgMs: 0,
            stallEventId: '',
            interventionReason: 'INIT',
            interventionCategory: 'NONE',
            protocol: data.protocol,
            p1Name: data.p1Name,
            p2Name: data.p2Name
        });

        socket.emit('experiment_created', { roomId });
    });

    // 参加
    socket.on('join_room', ({ roomId, playerNum }) => {
        const exp = experiments[roomId];
        if (!exp) return;
        socket.join(roomId);
        socket.roomId = roomId;
        socket.playerNum = playerNum;
        socket.userName = playerNum === "1" ? exp.p1Name : exp.p2Name;
        socket.emit('room_info', { userName: socket.userName, protocol: exp.protocol });
        
        resetStagnationTimer(roomId);
    });

    // メッセージ処理
    socket.on('chat_message', (data) => {
        const exp = experiments[socket.roomId];
        if (!exp) return;

        const now = Date.now();
        exp.messageSeq++;
        
        const log = {
            experimentId: exp.roomId,
            condition: exp.condition,
            timestamp: new Date().toISOString(),
            senderType: 'human',
            senderId: `p${socket.playerNum}`,
            senderName: socket.userName,
            messageText: data.message,
            messageSeq: exp.messageSeq,
            timeSinceLastHumanMsgMs: now - exp.lastHumanMsgTime,
            timeSinceLastMsgMs: now - exp.lastMsgTime,
            stallEventId: '',
            interventionReason: 'NONE',
            interventionCategory: 'NONE'
        };

        exp.lastMsgTime = now;
        exp.lastHumanMsgTime = now;
        writeLog(exp.roomId, log);

        io.to(exp.roomId).emit('chat_message', { userName: socket.userName, message: data.message, role: 'human' });
        resetStagnationTimer(exp.roomId);
    });

    function resetStagnationTimer(roomId) {
        const exp = experiments[roomId];
        if (!exp) return;
        if (exp.stagnationTimer) clearTimeout(exp.stagnationTimer);
        
        exp.stagnationTimer = setTimeout(() => {
            handleStallTrigger(roomId);
        }, exp.X * 1000);
    }

    function handleStallTrigger(roomId) {
        const exp = experiments[roomId];
        const now = Date.now();
        const stallId = uuidv4().substring(0, 6);
        exp.messageSeq++;

        let reason = "STALL_TRIGGER";
        let shouldSpeak = true;

        if (exp.condition === 'none') { reason = "CONDITION_NONE"; shouldSpeak = false; }
        else if (exp.interventionCount >= exp.N) { reason = "MAX_REACHED"; shouldSpeak = false; }
        else if (now - exp.lastInterventionTime < exp.C * 1000) { reason = "COOLDOWN"; shouldSpeak = false; }

        const categoryObj = botInterventions[exp.interventionCount % botInterventions.length];

        const log = {
            experimentId: exp.roomId,
            condition: exp.condition,
            timestamp: new Date().toISOString(),
            senderType: shouldSpeak ? 'bot' : 'system',
            senderId: 'bot',
            senderName: 'AI ぶんちゃん',
            messageText: '',
            messageSeq: exp.messageSeq,
            timeSinceLastHumanMsgMs: now - exp.lastHumanMsgTime,
            timeSinceLastMsgMs: now - exp.lastMsgTime,
            stallEventId: stallId,
            interventionReason: reason,
            interventionCategory: shouldSpeak ? categoryObj.category : 'NONE'
        };

        if (shouldSpeak) {
            const botMsg = categoryObj[exp.condition];
            log.messageText = botMsg;
            exp.interventionCount++;
            exp.lastInterventionTime = now;
            exp.lastMsgTime = now;
            writeLog(roomId, log);
            io.to(roomId).emit('chat_message', { userName: 'AI ぶんちゃん', message: botMsg, role: 'bot' });
            resetStagnationTimer(roomId); // 次の停滞監視へ
        } else {
            log.messageText = `[LOG] Stagnation detected but no msg: ${reason}`;
            writeLog(roomId, log);
        }
    }
});

server.listen(3000, () => console.log('Experiment Server: http://localhost:3000'));
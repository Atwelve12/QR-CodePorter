// 本地 TURN 服务器，仅用于开发/测试「中继链路」。
// 用法：node scripts/turn-server.mjs
// 然后在电脑端页面用 ?turn=turn:127.0.0.1:3478&turnuser=demo&turnpass=demo-pass&relayonly=1 打开。
import TurnServer from 'node-turn';

const port = Number(process.env.TURN_PORT ?? 3478);

const server = new TurnServer({
  authMech: 'long-term',
  realm: 'qr-codeporter.test',
  listeningPort: port,
  listeningIps: ['127.0.0.1'],
  relayIps: ['127.0.0.1'],
  credentials: { demo: 'demo-pass' },
  debugLevel: process.env.TURN_DEBUG ? 'INFO' : 'OFF',
});

server.start();
console.log(`TURN listening on 127.0.0.1:${port} (user demo / demo-pass)`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.stop();
    process.exit(0);
  });
}

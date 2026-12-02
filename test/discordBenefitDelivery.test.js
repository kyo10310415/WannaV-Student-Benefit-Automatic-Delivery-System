const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createRequire } = require('node:module');
const { ChannelType, Events, GatewayDispatchEvents, GatewayOpcodes, REST, Routes } = require('discord.js');

// Use the same ws installation as the Discord Gateway client.
const discordRequire = createRequire(require.resolve('discord.js'));
const gatewayRequire = createRequire(discordRequire.resolve('@discordjs/ws'));
const { WebSocketServer } = gatewayRequire('ws');

test('Discord接続を再開したあとに特典を送り、送信履歴を記録する', { timeout: 10000 }, async (t) => {
  t.mock.method(require('dotenv'), 'config', () => ({}));
  process.env.DISCORD_BOT_TOKEN = 'fixture-only';
  process.env.DATABASE_URL = 'postgresql://fixture:fixture-only@localhost/fixture';
  const gateway = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  let client;
  const { initializeDiscordBot, disconnectBot } = require('../src/services/discord');
  t.after(async () => {
    if (client) {
      await client.destroy();
    } else {
      disconnectBot();
    }
    for (const socket of gateway.clients) socket.terminate();
    await new Promise(resolve => gateway.close(resolve));
  });
  await once(gateway, 'listening');

  const gatewayUrl = `ws://127.0.0.1:${gateway.address().port}`;
  const bot = { id: '100000000000000001', username: 'fixture-bot', discriminator: '0', bot: true };
  const channelId = '100000000000000002';
  const messageId = '100000000000000003';
  const student = {
    studentId: 'FIXTURE-001',
    studentName: 'テスト生徒',
    planType: 'スタンダードプラン',
    discordUserId: '100000000000000004',
    discordChannelUrl: `https://discord.com/channels/100000000000000005/${channelId}`
  };
  const sessionId = 'fixture-session';
  const handshakes = [];
  gateway.on('connection', socket => {
    const send = payload => socket.send(JSON.stringify(payload));
    socket.on('message', data => {
      const { op, d } = JSON.parse(data.toString());
      switch (op) {
        case GatewayOpcodes.Identify:
          handshakes.push({ op });
          send({
            op: GatewayOpcodes.Dispatch,
            t: GatewayDispatchEvents.Ready,
            s: 1,
            d: {
              user: bot,
              application: { id: bot.id, flags: 0 },
              guilds: [],
              session_id: sessionId,
              resume_gateway_url: gatewayUrl
            }
          });
          break;
        case GatewayOpcodes.Resume:
          handshakes.push({ op, sessionId: d.session_id, sequence: d.seq });
          send({ op: GatewayOpcodes.Dispatch, t: GatewayDispatchEvents.Resumed, s: 2, d: {} });
          break;
        case GatewayOpcodes.Heartbeat:
          send({ op: GatewayOpcodes.HeartbeatAck, d: null });
          break;
      }
    });
    send({ op: GatewayOpcodes.Hello, d: { heartbeat_interval: 1000 } });
  });

  const deliveries = [];
  t.mock.method(REST.prototype, 'request', async ({ method, fullRoute, body }) => {
    if (method === 'GET' && fullRoute === Routes.gatewayBot()) {
      return {
        url: gatewayUrl,
        shards: 1,
        session_start_limit: { total: 10, remaining: 10, reset_after: 60000, max_concurrency: 1 }
      };
    }
    if (method === 'GET' && fullRoute === Routes.channel(channelId)) {
      return { id: channelId, type: ChannelType.DM };
    }
    if (method === 'POST' && fullRoute === Routes.channelMessages(channelId)) {
      deliveries.push({ route: fullRoute, content: body.content });
      return { id: messageId, channel_id: channelId, content: body.content };
    }
    assert.fail(`Unexpected Discord REST request: ${method} ${fullRoute}`);
  });

  const sheets = require('../src/services/googleSheets');
  const database = require('../src/db/database');
  const benefitMessage = '10日達成おめでとうございます';
  const updates = [];
  const logs = [];
  t.mock.method(sheets, 'getStudentInfo', async () => [student]);
  t.mock.method(sheets, 'getTenDayAchievementDates', async () => ({ [student.studentId]: '2000/01/01' }));
  t.mock.method(sheets, 'getPaymentStatus', async () => ({}));
  t.mock.method(sheets, 'getMessageForBenefit', async () => benefitMessage);
  t.mock.method(database, 'getOrCreateStudentHistory', async () => ({}));
  t.mock.method(database, 'getBenefitImage', async () => null);
  t.mock.method(database, 'updateBenefitHistory', async (...args) => updates.push(args));
  t.mock.method(database, 'createSendLog', async entry => logs.push(entry));
  const { processAllBenefits } = require('../src/services/benefitService');

  client = await initializeDiscordBot();
  assert.equal(client.isReady(), true);
  assert.deepEqual(handshakes, [{ op: GatewayOpcodes.Identify }]);

  const resumed = once(client, Events.ShardResume, { signal: AbortSignal.timeout(5000) });
  const [socket] = gateway.clients;
  socket.close(1001, 'fixture gateway restart');
  await resumed;
  assert.equal(client.isReady(), true);
  assert.deepEqual(handshakes, [
    { op: GatewayOpcodes.Identify },
    { op: GatewayOpcodes.Resume, sessionId, sequence: 1 }
  ]);

  assert.deepEqual(await processAllBenefits(), { total: 1, success: 1, failed: 0, skipped: 0, errors: [] });
  const content = `<@${student.discordUserId}>\n${benefitMessage}`;
  assert.deepEqual(deliveries, [{ route: Routes.channelMessages(channelId), content }]);
  assert.deepEqual(updates, [[student.studentId, '10日達成']]);
  assert.deepEqual(logs, [{
    studentId: student.studentId,
    studentName: student.studentName,
    benefitRank: '10日達成',
    planType: student.planType,
    messageContent: content,
    discordChannelUrl: student.discordChannelUrl,
    status: 'success'
  }]);
});

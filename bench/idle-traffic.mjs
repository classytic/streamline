/**
 * Idle database traffic of one worker process: 11 workflows, no work, lab-style 2 s pickup.
 *
 *   npm run build && node bench/idle-traffic.mjs [seconds=120] [maxIdleInterval]
 *
 * Starts its own mongod (mongodb-memory-server), counts every command the driver sends
 * (`monitorCommands`), and stops the mongod by the pid it started. With `maxIdleInterval`
 * omitted the scheduler config is exactly the lab's pre-ceiling config.
 */
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { createWorkflow } from '../dist/index.mjs';

const seconds = Number(process.argv[2] ?? 120);
const ceiling = process.argv[3] ? Number(process.argv[3]) : undefined;
const pickup = 2000;
const scheduler = {
  heartbeatInterval: 30_000,
  staleThreshold: 120_000,
  staleCheckInterval: pickup,
  basePollInterval: pickup,
  minPollInterval: pickup,
  maxPollInterval: pickup,
  ...(ceiling !== undefined ? { maxIdleInterval: ceiling } : {}),
};

const mongod = await MongoMemoryServer.create();
const pid = mongod.instanceInfo?.instance?.mongodProcess?.pid;
console.log(`mongod pid ${pid}`);

const counts = new Map();
const stamps = [];
await mongoose.connect(mongod.getUri('idle-bench'), { monitorCommands: true });
await mongoose.connection.db.collection('workflow_runs').insertOne({ _id: 'seed', status: 'done' });
mongoose.connection.getClient().on('commandStarted', (e) => {
  counts.set(e.commandName, (counts.get(e.commandName) ?? 0) + 1);
  stamps.push(Date.now());
});

const t0 = Date.now();
const workflows = [];
for (let i = 0; i < 11; i++) {
  workflows.push(
    createWorkflow(`idle-wf-${i}`, {
      scheduler,
      steps: { only: async () => ({ ok: true }) },
      context: () => ({}),
    }),
  );
}

await new Promise((r) => setTimeout(r, seconds * 1000));
const t1 = Date.now();

const total = stamps.length;
const lastMinute = stamps.filter((t) => t >= t1 - 60_000).length;
console.log(
  JSON.stringify(
    {
      config: scheduler,
      workflows: workflows.length,
      seconds: (t1 - t0) / 1000,
      commands: total,
      perSecond: +(total / ((t1 - t0) / 1000)).toFixed(3),
      lastMinute,
      lastMinutePerSecond: +(lastMinute / 60).toFixed(3),
      byCommand: Object.fromEntries(counts),
      schedulerStats: workflows[0].engine.getSchedulerStats(),
    },
    null,
    2,
  ),
);

for (const wf of workflows) wf.shutdown();
await mongoose.disconnect();
await mongod.stop();

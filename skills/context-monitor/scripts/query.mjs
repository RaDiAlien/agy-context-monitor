import { createDashboardService } from '../../../sidecars/dashboard/main.mjs';
import { VALID_RANGE_DAYS } from '../../../sidecars/dashboard/lib/usage-rollup.mjs';

function parseArgs(argv) {
  const opts = {
    conversationId: '',
    includeHistory: false,
    includeHealth: false,
    rangeDays: 30,
    stepLimit: 10,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--history' || arg === '-H') {
      opts.includeHistory = true;
    } else if (arg === '--health') {
      opts.includeHealth = true;
    } else if ((arg === '--conversation' || arg === '-c') && argv[i + 1]) {
      opts.conversationId = argv[++i];
    } else if (arg.startsWith('--conversation=')) {
      opts.conversationId = arg.slice('--conversation='.length);
    } else if ((arg === '--steps' || arg === '-s') && argv[i + 1] !== undefined) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        opts.stepLimit = Math.min(80, parsed);
      }
    } else if (arg.startsWith('--steps=')) {
      const parsed = Number.parseInt(arg.slice('--steps='.length), 10);
      if (Number.isFinite(parsed) && parsed >= 0) {
        opts.stepLimit = Math.min(80, parsed);
      }
    } else if ((arg === '--range' || arg === '-r') && argv[i + 1] !== undefined) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (VALID_RANGE_DAYS.includes(parsed)) {
        opts.rangeDays = parsed;
      }
    } else if (arg.startsWith('--range=')) {
      const parsed = Number.parseInt(arg.slice('--range='.length), 10);
      if (VALID_RANGE_DAYS.includes(parsed)) {
        opts.rangeDays = parsed;
      }
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const service = createDashboardService({ env: process.env });
  const result = {};

  const query = opts.conversationId ? { conversationId: opts.conversationId } : {};
  const metricsReply = service.getMetrics(query);
  if (metricsReply.status !== 200) {
    process.stderr.write(`${metricsReply.body}\n`);
    process.exit(1);
  }

  const metrics = JSON.parse(metricsReply.body);
  const { preferences, capacityPresets, steps, ...coreMetrics } = metrics;
  result.session = {
    ...coreMetrics,
    recentSteps: opts.stepLimit > 0 ? (steps || []).slice(-opts.stepLimit) : [],
  };

  if (opts.includeHistory) {
    const histReply = service.getHistory({ range: String(opts.rangeDays) });
    if (histReply.status === 200) {
      const hist = JSON.parse(histReply.body);
      const range = hist.range || {};
      result.history = {
        timezone: hist.timezone,
        rangeDays: range.days ?? opts.rangeDays,
        startKey: range.startKey ?? null,
        endKey: range.endKey ?? null,
        conversationCount: range.totals?.conversations ?? 0,
        ledgerConversations: range.ledgerConversations ?? 0,
        totals: range.totals ?? hist.totals,
        bySurface: range.bySurface ?? [],
        byModel: range.byModel ?? [],
        modelPerf: range.modelPerf ?? [],
        byWorkspace: range.byWorkspace ?? [],
        dailyBudget: hist.dailyBudget ?? null,
        sources: hist.sources ?? [],
        recent7d: (hist.daily || []).slice(-7),
        allTimeTotals: hist.totals,
      };
    }
  }

  if (opts.includeHealth) {
    const healthReply = service.getHealth();
    if (healthReply.status === 200) {
      result.health = JSON.parse(healthReply.body);
    }
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main();

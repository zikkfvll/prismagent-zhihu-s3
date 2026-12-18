import { execFileSync } from 'node:child_process'
import { cpus, platform, arch } from 'node:os'
import { fileURLToPath } from 'node:url'

const QUERIES = [
  '我应该选离家近的实习还是有导师的远程项目？',
  '我的汇报语言选哪种？',
  '下个月的报销方式怎么安排？',
  '会议室和会议纪要有什么要求？',
  '投稿期刊和排版工具选什么？',
  '实验班次和操作台号安排在哪？',
  '差旅酒店商圈选哪个区域？',
  '课程答疑渠道和作业批改方式是什么？',
  '本学期周末能不能到岗？',
  '出行日期和出行车站选哪天？',
]

const MEMORIES_20 = [
  '本人 报销方式 银行卡 我的报销方式选银行卡。',
  '本人 票据类型 电子发票 我的票据类型选电子发票。',
  '本人 审批人 财务主管 涉及报销方式变更时先找财务主管审批。',
  '本人 提交渠道 内网表单 关于报销方式的说明统一走内网表单提交。',
  '本人 归档目录 年度凭证 核对报销方式后把回执放进年度凭证目录。',
  '本人 报销方式 公务卡 我的报销方式选公务卡。',
  '本人 会议室 松涛厅 我的会议室选松涛厅。',
  '本人 会议室 竹韵厅 我的会议室选竹韵厅。',
  '本人 抄送对象 项目秘书 每次确认会议纪要时同步抄送项目秘书。',
  '本人 保存目录 共享云盘 会议纪要的附件模板放在共享云盘里。',
  '本人 复核节点 会后两小时 有关会议纪要的格式提醒在会后两小时发出。',
  '本人 会议纪要 逐字稿 我的会议纪要选逐字稿。',
  '本人 投稿期刊 计算学报 我的投稿期刊选计算学报。',
  '本人 排版工具 乳胶模板 我的排版工具选乳胶模板。',
  '本人 投稿期刊 综述月刊 我的投稿期刊不能选综述月刊。',
  '本人 实验班次 早班 我的实验班次选早班。',
  '本人 操作台号 三号台 我的操作台号选三号台。',
  '本人 防护服尺码 中号 我的防护服尺码选中号。',
  '本人 酒店商圈 火车站旁 我的酒店商圈选火车站旁。',
  '本人 答疑渠道 课程群 我的答疑渠道选课程群。',
]

function quantile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b)
  const pos = p * (sorted.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

async function runSingle(threads: number, queryRuns: number, batchRuns: number) {
  const baselineRssBytes = process.memoryUsage().rss
  const t0 = performance.now()
  // Dynamic import after baseline RSS so onnxruntime-node native binary RSS is counted.
  const { onnxEncoder } = await import('../src/onnx.ts')
  const handle = await onnxEncoder({ threads })
  const coldLoadMs = performance.now() - t0
  const afterLoadRssBytes = process.memoryUsage().rss

  try {
    for (let i = 0; i < 5; i++) await handle.encoder.query(QUERIES[i % QUERIES.length])
    const queryTimes: number[] = []
    for (let i = 0; i < queryRuns; i++) {
      const start = performance.now()
      await handle.encoder.query(QUERIES[i % QUERIES.length])
      queryTimes.push(performance.now() - start)
    }

    for (let i = 0; i < 3; i++) await handle.encoder.documents(MEMORIES_20)
    const batchTimes: number[] = []
    for (let i = 0; i < batchRuns; i++) {
      const start = performance.now()
      await handle.encoder.documents(MEMORIES_20)
      batchTimes.push(performance.now() - start)
    }

    const afterInferRssBytes = process.memoryUsage().rss
    const peakRssBytes = process.resourceUsage().maxRSS * 1024
    return {
      threads,
      version: handle.encoder.version,
      coldLoadMs: +coldLoadMs.toFixed(2),
      queryTimes,
      batchTimes,
      baselineRssMiB: +(baselineRssBytes / 1048576).toFixed(2),
      afterLoadRssMiB: +(afterLoadRssBytes / 1048576).toFixed(2),
      afterInferRssMiB: +(afterInferRssBytes / 1048576).toFixed(2),
      rssDeltaMiB: +((afterInferRssBytes - baselineRssBytes) / 1048576).toFixed(2),
      peakRssMiB: +(peakRssBytes / 1048576).toFixed(2),
      peakRssDeltaMiB: +((peakRssBytes - baselineRssBytes) / 1048576).toFixed(2),
    }
  } finally {
    await handle.close()
  }
}

if (import.meta.main) {
  const self = fileURLToPath(import.meta.url)
  const threads = Number(process.argv.find(a => a.startsWith('--threads='))?.slice('--threads='.length) ?? '2')
  const queryRuns = Number(process.argv.find(a => a.startsWith('--queries='))?.slice('--queries='.length) ?? '50')
  const batchRuns = Number(process.argv.find(a => a.startsWith('--batches='))?.slice('--batches='.length) ?? '15')
  const trials = Number(process.argv.find(a => a.startsWith('--trials='))?.slice('--trials='.length) ?? '3')

  if (process.argv.includes('--single')) {
    const res = await runSingle(threads, queryRuns, batchRuns)
    process.stdout.write(JSON.stringify(res) + '\n')
  } else {
    const runs = []
    for (let i = 0; i < trials; i++) {
      const raw = execFileSync(process.execPath, [
        self, '--single', `--threads=${threads}`, `--queries=${queryRuns}`, `--batches=${batchRuns}`,
      ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      runs.push(JSON.parse(raw))
    }
    const allQuery = runs.flatMap(r => r.queryTimes as number[])
    const allBatch = runs.flatMap(r => r.batchTimes as number[])
    const coldLoads = runs.map(r => r.coldLoadMs as number)
    const rssDeltas = runs.map(r => r.rssDeltaMiB as number)
    const peakDeltas = runs.map(r => r.peakRssDeltaMiB as number)
    const summary = {
      machine: {
        platform: `${platform()}/${arch()}`,
        cpu: cpus()[0]?.model ?? 'unknown',
        logicalCpus: cpus().length,
        node: process.version,
        note: '本机实测（仅限制算子内线程为 2），不代表生产 2 核 x86_64 服务器表现。',
      },
      config: { threads, interOpNumThreads: 1, trials, queryRunsPerTrial: queryRuns, batch20RunsPerTrial: batchRuns },
      coldStartMs: {
        runs: coldLoads,
        median: +quantile(coldLoads, 0.5).toFixed(2),
        max: +Math.max(...coldLoads).toFixed(2),
      },
      singleQueryMs: {
        samples: allQuery.length,
        p50: +quantile(allQuery, 0.5).toFixed(2),
        p95: +quantile(allQuery, 0.95).toFixed(2),
        mean: +(allQuery.reduce((a, b) => a + b, 0) / allQuery.length).toFixed(2),
      },
      batch20MemoriesMs: {
        samples: allBatch.length,
        p50: +quantile(allBatch, 0.5).toFixed(2),
        p95: +quantile(allBatch, 0.95).toFixed(2),
        mean: +(allBatch.reduce((a, b) => a + b, 0) / allBatch.length).toFixed(2),
      },
      rssMiB: {
        baselineRuns: runs.map(r => r.baselineRssMiB),
        afterLoadRuns: runs.map(r => r.afterLoadRssMiB),
        afterInferRuns: runs.map(r => r.afterInferRssMiB),
        steadyDeltaRuns: rssDeltas,
        steadyDeltaMax: +Math.max(...rssDeltas).toFixed(2),
        peakDeltaRuns: peakDeltas,
        peakDeltaMax: +Math.max(...peakDeltas).toFixed(2),
      },
    }
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  }
}

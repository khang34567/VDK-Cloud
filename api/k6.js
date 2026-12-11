export default async function handler(req, res) {
  const token = process.env.GITHUB_TOKEN;
  const owner = process.env.GITHUB_OWNER || 'khang34567';
  const repo = process.env.GITHUB_REPO || 'VDK-Cloud';
  const appPin = process.env.APP_PIN || '';
  const workflowFile = 'load-test.yml';

  if (!token) {
    return res.status(500).json({ error: 'Thiếu biến môi trường GITHUB_TOKEN trên Vercel.' });
  }

  if (appPin) {
    const clientPin = req.headers['x-app-pin'] || '';
    if (clientPin !== appPin) {
      return res.status(401).json({ error: 'Sai mã PIN truy cập.' });
    }
  }

  const ghHeaders = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'VDK-Cloud-Ops-v2',
  };

  // POST: Kích hoạt test mới hoặc Hủy bài test đang chạy
  if (req.method === 'POST') {
    const body = req.body || {};

    if (body.action === 'cancel' && body.run_id) {
      const cancelRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/actions/runs/${body.run_id}/cancel`,
        { method: 'POST', headers: ghHeaders }
      );
      if (!cancelRes.ok && cancelRes.status !== 202) {
        const txt = await cancelRes.text();
        return res.status(cancelRes.status).json({ error: `Không thể dừng: ${txt}` });
      }
      return res.status(200).json({ ok: true, cancelled: true });
    }

    const {
      target_url,
      mode = 'constant_rps',
      rps = '50',
      vus = '50',
      duration = '30s',
      iterations = '500',
      nocache = true,
    } = body;

    if (!target_url || !/^https?:\/\//i.test(target_url)) {
      return res.status(400).json({ error: 'URL mục tiêu phải bắt đầu bằng http:// hoặc https://' });
    }

    const dispatchRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/dispatches`,
      {
        method: 'POST',
        headers: { ...ghHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref: 'main',
          inputs: {
            target_url: String(target_url).trim(),
            mode: String(mode),
            rps: String(rps),
            vus: String(vus),
            duration: String(duration),
            iterations: String(iterations),
            nocache: String(Boolean(nocache)),
          },
        }),
      }
    );

    if (!dispatchRes.ok) {
      const errText = await dispatchRes.text();
      return res.status(dispatchRes.status).json({ error: `GitHub từ chối: ${errText}` });
    }

    return res.status(200).json({ ok: true });
  }

  // GET: Lấy trạng thái trực tiếp + đo nhịp sống web + kết quả k6
  if (req.method === 'GET') {
    const runsRes = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowFile}/runs?per_page=5`,
      { headers: ghHeaders }
    );
    if (!runsRes.ok) {
      return res.status(runsRes.status).json({ error: 'Không kết nối được GitHub Actions.' });
    }

    const runsData = await runsRes.json();
    const runs = runsData.workflow_runs || [];
    const latestRun = runs[0] || null;

    if (!latestRun) {
      return res.status(200).json({ run: null, history: [], metrics: null, liveProbe: null });
    }

    let activeStep = null;
    let jobId = null;

    try {
      const jobsRes = await fetch(
        `https://api.github.com/repos/${owner}/${repo}/actions/runs/${latestRun.id}/jobs`,
        { headers: ghHeaders }
      );
      if (jobsRes.ok) {
        const jobsData = await jobsRes.json();
        const job = jobsData.jobs?.[0];
        if (job) {
          jobId = job.id;
          const runningStep = (job.steps || []).find((s) => s.status === 'in_progress');
          if (runningStep) {
            activeStep = runningStep.name;
          } else if (latestRun.status !== 'completed') {
            activeStep = 'Đang khởi tạo máy ảo Ubuntu...';
          }
        }
      }
    } catch (_) {}

    // Đo nhịp sống trực tiếp của web mục tiêu trong lúc GitHub Actions đang chạy
    let liveProbe = null;
    const probeUrl = (req.query?.probe_url || '').trim();
    if (latestRun.status !== 'completed' && /^https?:\/\//i.test(probeUrl)) {
      const t0 = Date.now();
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        const pRes = await fetch(probeUrl, {
          method: 'GET',
          signal: controller.signal,
          headers: { 'User-Agent': 'VDK-Live-Monitor/2.0', 'Cache-Control': 'no-cache' },
        });
        clearTimeout(timer);
        const ms = Date.now() - t0;
        const code = pRes.status;

        if (code >= 200 && code < 300) {
          liveProbe = {
            code,
            level: 'ok',
            label: `${code} (OK): Web vẫn bình thường`,
            detail: `Phản hồi trực tiếp ${ms} ms trong lúc đang chịu tải`,
            latencyMs: ms,
          };
        } else if (code === 429) {
          liveProbe = {
            code: 429,
            level: 'warn',
            label: '429 (Rate Limit): Web đang bật khiên chặn',
            detail: `Server từ chối bớt truy cập (${ms} ms)`,
            latencyMs: ms,
          };
        } else if (code === 403) {
          liveProbe = {
            code: 403,
            level: 'warn',
            label: '403 (WAF Block): Bị tường lửa chặn',
            detail: `WAF/Cloudflare đang chặn kết nối (${ms} ms)`,
            latencyMs: ms,
          };
        } else {
          liveProbe = {
            code,
            level: 'error',
            label: `${code} (Error): Lỗi / Web hết chịu nổi!`,
            detail: `Server trả mã lỗi ${code} (${ms} ms)`,
            latencyMs: ms,
          };
        }
      } catch (e) {
        const ms = Date.now() - t0;
        liveProbe = {
          code: 0,
          level: 'error',
          label: 'Timeout (Error): Lỗi / Web hết chịu nổi!',
          detail: `Web treo không phản hồi sau ${ms} ms`,
          latencyMs: ms,
        };
      }
    }

    // Bóc tách toàn bộ log & kết luận khi chạy xong
    let metrics = null;
    if (latestRun.status === 'completed' && jobId) {
      try {
        const logRes = await fetch(
          `https://api.github.com/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`,
          { headers: ghHeaders }
        );
        if (logRes.ok) {
          const logText = await logRes.text();
          const m200 = logText.match(/custom_200_ok\.+:\s+(\d+)/);
          const m429 = logText.match(/custom_429_rl\.+:\s+(\d+)/);
          const m5xx = logText.match(/custom_5xx_err\.+:\s+(\d+)/);
          const mOther = logText.match(/custom_other_status\.+:\s+(\d+)/);
          const mReqs = logText.match(/http_reqs\.+:\s+(\d+)\s+([0-9.]+)\/s/);
          const mAvg = logText.match(/http_req_duration\.+:\s+avg=([0-9.]+(?:ms|s|µs|us))/);
          const mP95 = logText.match(/http_req_duration\.+:.*p\(95\)=([0-9.]+(?:ms|s|µs|us))/);

          const ok = m200 ? Number(m200[1]) : 0;
          const rl = m429 ? Number(m429[1]) : 0;
          const err = m5xx ? Number(m5xx[1]) : 0;
          const other = mOther ? Number(mOther[1]) : 0;
          const total = mReqs ? Number(mReqs[1]) : ok + rl + err + other;
          const rps = mReqs ? Number(mReqs[2]).toFixed(1) : '0.0';
          const avg = mAvg ? mAvg[1] : '—';
          const p95 = mP95 ? mP95[1] : '—';

          const okPct = total > 0 ? (ok / total) * 100 : 0;
          const rlPct = total > 0 ? (rl / total) * 100 : 0;
          const errPct = total > 0 ? (err / total) * 100 : 0;

          let verdict;
          if (latestRun.conclusion === 'cancelled') {
            verdict = {
              level: 'warn',
              title: 'Đã dừng khẩn cấp (Cancelled)',
              detail: 'Bài test đã được ngắt theo lệnh của bạn.',
            };
          } else if (total === 0) {
            verdict = {
              level: 'error',
              title: 'Lỗi chạy kịch bản (0 Request)',
              detail: 'Kiểm tra lại URL mục tiêu hoặc mở log GitHub để xem chi tiết.',
            };
          } else if (errPct >= 50) {
            verdict = {
              level: 'error',
              title: 'Timeout / 5xx (Error): Lỗi / Web hết chịu nổi!',
              detail: `${errPct.toFixed(1)}% request bị timeout hoặc lỗi 5xx (${err}/${total} req).`,
            };
          } else if (rlPct >= 30) {
            verdict = {
              level: 'warn',
              title: '429 (Rate Limit): Web đã bật khiên chặn spam',
              detail: `${rlPct.toFixed(1)}% request bị giới hạn tốc độ (${rl}/${total} req), ${ok} req vẫn OK.`,
            };
          } else if (errPct >= 10) {
            verdict = {
              level: 'warn',
              title: `Cảnh báo quá tải (${okPct.toFixed(0)}% OK)`,
              detail: `Có ${err} request lỗi/timeout (${errPct.toFixed(1)}%), độ trễ p95 đạt ${p95}.`,
            };
          } else {
            verdict = {
              level: 'ok',
              title: '200 (OK): Web vẫn bình thường',
              detail: `Chịu tải tốt ${okPct.toFixed(1)}% thành công (${ok}/${total} req) • p95: ${p95}.`,
            };
          }

          metrics = {
            ok,
            rl,
            err,
            other,
            total,
            rps,
            avg,
            p95,
            okPct: okPct.toFixed(1),
            rlPct: rlPct.toFixed(1),
            errPct: errPct.toFixed(1),
            verdict,
          };
        }
      } catch (_) {}
    }

    const history = runs.map((r) => ({
      id: r.id,
      run_number: r.run_number,
      status: r.status,
      conclusion: r.conclusion,
      created_at: r.created_at,
      html_url: r.html_url,
    }));

    return res.status(200).json({
      run: {
        id: latestRun.id,
        run_number: latestRun.run_number,
        status: latestRun.status,
        conclusion: latestRun.conclusion,
        html_url: latestRun.html_url,
        created_at: latestRun.created_at,
        active_step: activeStep,
      },
      history,
      liveProbe,
      metrics,
    });
  }

  return res.status(405).json({ error: 'Method not allowed' });
}

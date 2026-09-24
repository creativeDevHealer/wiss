const response = await fetch("http://127.0.0.1:3001/health", {
  headers: { authorization: `Bearer ${process.env.RECORDER_API_KEY}` },
  signal: AbortSignal.timeout(3000),
});
if (!response.ok || !(await response.json()).ready) process.exitCode = 1;

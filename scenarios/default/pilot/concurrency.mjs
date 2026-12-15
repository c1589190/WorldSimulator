async function runConcurrent(items, limit, worker) {
  const workersCount = Math.max(1, Math.min(limit, items.length || 1));
  const results = new Array(items.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: workersCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

export { runConcurrent };

// GET handles first-time setup on the server. A failed read must never
// trigger a write or let the editor start from placeholder defaults.
async function fetchSavedConfig(request = fetch) {
  const response = await request('/api/config', { cache: 'no-store' });
  if (!response.ok) throw new Error(`Configuration request failed (${response.status})`);

  const data = await response.json();
  if (!Array.isArray(data?.config?.meals)) {
    throw new Error('Invalid configuration response');
  }
  return data.config;
}

module.exports = { fetchSavedConfig };

import { CONFIG } from '../../config.js';

export async function sendAlert(message) {
  console.warn(`[ALERT] ${message}`);
  if (!CONFIG.notifyWebhookUrl) return;

  try {
    await fetch(CONFIG.notifyWebhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: message,
        title: 'QQ 农场挂机告警',
        body: message,
      }),
    });
  } catch (err) {
    console.error('[Notify] 推送失败:', err.message);
  }
}

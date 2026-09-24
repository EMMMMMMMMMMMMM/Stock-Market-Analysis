/**
 * 轻量量化 + AI 分析闭环 v2.2 - 新闻资讯适配器 (News Provider Adapter)
 * 依据 13_上层 与 18_上层：支持离线降级与优雅回退，不可阻塞量化主流程
 */

const fs = require('fs');
const path = require('path');

const NEWS_CACHE_DIR = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'news_cache')
  : path.join(__dirname, '..', 'data', 'news_cache');

/**
 * 依据标的代码获取关联资讯 (支持优雅降级)
 */
async function fetchRelatedNews(stockCode, _options = {}) {
  try {
    const filePath = path.join(NEWS_CACHE_DIR, `${stockCode}.json`);
    if (fs.existsSync(filePath)) {
      const content = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const items = Array.isArray(content) ? content : (content.items || []);
      if (items.length > 0) {
        return {
          status: 'available',
          items: items.slice(0, 10),
        };
      }
    }

    // 默认降级态：未配置或暂无数据
    return {
      status: 'unavailable',
      items: [],
      warning: 'NEWS_SOURCE_UNAVAILABLE',
    };
  } catch (err) {
    return {
      status: 'unavailable',
      items: [],
      warning: `NEWS_PROVIDER_ERROR: ${err.message}`,
    };
  }
}

module.exports = {
  fetchRelatedNews,
};

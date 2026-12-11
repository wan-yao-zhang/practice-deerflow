# 外链工作台使用指南（Githubbox Backlink Workbench）

线上入口：**https://githubbox.info/backlinks**

## 一、五个核心页面
1. **每日执行**（`/backlinks`）：置顶复盘规则提醒 + 站点头卡一键复制 + 锚文本健康提示 + 今日执行队列 + S 级种子 & 可引流优先推荐。
2. **总资源库**（`/backlinks/resources`）：根域名去重唯一真相源；支持按 **S/A/B/C 等级**、**实战五级状态**、**渠道类型**、**内容载体（文案/图片/视频/音频/字体/Skill/MCP/工具模板）**、**种子外链**、**冷启动可引流** 筛选。
3. **Semrush 导入 / 收集**（`/backlinks/import`）：直接上传 Semrush Backlinks / Referring Domains CSV，自动按根域名聚合并保留最多 3 条竞品示例页 URL。
4. **站点档案**（`/backlinks/projects`）：自动关联 `metrics_sites` 里的站点，固定创始人身份、`@站点域名` 注册邮箱与 200 目标页清单。
5. **复盘与巡检**（`/backlinks/reviews`）：锚文本比例体检 + 目标页分散度 + 内容载体分布 + GSC 28 天数据联动 + 一键批量核对上线链接 + 待查 Google 收录晋升 S 级 + 复盘日志与置顶规则沉淀。

---

## 二、其他 Agent 边发外链边存档（JSON API）

### 1. 开工前拉取候选 + 置顶规则
```bash
curl "https://githubbox.info/backlinks/api/next?site=askauraloom.com&limit=10"
```
可选参数：`carrier=mcp|image|video|audio|copy|skill|font|tool`、`type=directory|profile|blog|guest_post|forum`、`traffic=1`、`seed=1`。

### 2. 边发边实时存档（单条或批量 `{"items":[...]}`）
```bash
curl -X POST "https://githubbox.info/backlinks/api/log" \
  -H "content-type: application/json" \
  -d '{
    "site": "askauraloom.com",
    "platform_url": "https://www.toolify.ai/submit",
    "status": "pending_review",
    "target_url": "https://askauraloom.com/",
    "anchor_type": "naked",
    "published_url": "https://www.toolify.ai/tool/askauraloom",
    "resource_type": "directory",
    "content_carrier": "general",
    "grade": "A",
    "brings_traffic": false,
    "skip_reason": "",
    "account_note": "hi@askauraloom.com",
    "notes": "已提交免费队列",
    "verify": true
  }'
```

---

## 三、本地批量补 AITDK 月流量（0 CF 额外费用）
在本地运行（自带 `.aitdk-cache.json` 缓存，查过不重抓）：
```bash
node scripts/enrich-aitdk-traffic.mjs --base https://githubbox.info --limit 100 --delay 1500
```

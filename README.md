# duckai-stack

将 [duck.ai](https://duck.ai) 包装成 **OpenAI 兼容 API** 的可自部署项目，包含三部分：

| 目录 | 作用 | 形态 |
| --- | --- | --- |
| `croxy/` | 出站代理层：croxy 代理配置 + croxy 网页会话池 | Node 库，被主服务 `require` |
| `captcha/` | 本地验证码求解：Node HTTP 服务 + Python ONNX 判鸭模型 | 独立进程，默认 `127.0.0.1:9977` |
| `duck-main/` | 主服务：OpenAI 兼容 chat / 图片生成 | 独立进程，默认 `0.0.0.0:8899` |

## 提供的接口（OpenAI 格式）

- `POST /v1/chat/completions` — 对话，支持 `stream`、`tools` / `tool_calls`、`reasoning_content`
- `POST /v1/images/generations` — 文生图 / 参考图生图，支持 `n`、`size`、`response_format`
- `POST /v1/images/edits` — 图片编辑（multipart 上传 `image`，或 JSON 传 data URL/URL/base64），支持 `n`、`size`、`response_format` 和 `mask`（遮罩引导 + 本地回贴，未遮罩区域保持原样）
- `GET /v1/models` — 模型列表
- `GET /health` — 健康检查
- `GET /files/:name` — 生成的图片静态文件

Base URL：`http://<host>:8899/v1`

## 快速开始

```bash
git clone <repo-url> duckai-stack
cd duckai-stack
cp .env.example .env          # 可选：按需修改
npm install                   # 安装根工作区依赖
python3 -m pip install -r captcha/requirements.txt
bash start.sh                 # 一条命令同时拉起 captcha + duck-main
cat data/api_key              # 首次启动自动生成的 API Key
```

> 认证永远开启。`API_KEY` 留空时会自动生成随机 key 并保存到 `data/api_key`（权限 600）；也可在 `.env` 里显式指定。所有请求都要带 `Authorization: Bearer <key>` 或 `x-api-key: <key>`。

验证：

```bash
KEY=$(cat data/api_key)
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/health
curl -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/v1/models
```

对话：

```bash
KEY=$(cat data/api_key)
curl http://127.0.0.1:8899/v1/chat/completions \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"hello"}]}'
```

生成图片：

```bash
KEY=$(cat data/api_key)
curl http://127.0.0.1:8899/v1/images/generations \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gpt-6-luna","prompt":"a cute duck on a pond","n":1,"size":"1024x1024"}'
```

## 配置

所有配置通过根目录 `.env`（或环境变量）提供，见 `.env.example`。默认使用 croxy 网页会话模式，**不需要任何代理账号**。

- `API_KEY`：认证永远开启；留空则自动生成并保存到 `data/api_key`。
- `HOST`：默认 `127.0.0.1`（仅本机）。公网部署请置于 Nginx/TLS 之后，并在确认鉴权后改为 `0.0.0.0`。
- `PUBLIC_BASE_URL`：图片返回绝对 URL 时使用；不设则用请求 Host。
- `CAPTCHA_SOLVER`：验证码服务地址，默认 `http://127.0.0.1:9977/topk`，该服务应只监听本机。
- `CORS_ORIGIN`：CORS 允许来源，默认 `*`。
- `CROXY_WEB=1`：走 croxy 网页会话池（默认）。内置多个 croxy 前端域名，启动时自动探测可用项并缓存到 `data/croxy_front.json`；全部失败时回退到内置 IP+SNI。可用 `CROXY_WEB_FRONTS`、`CROXY_WEB_LOCALE`、`CROXY_WEB_IPS` 覆盖。
- 并发：`MAX_CONCURRENCY` 配合 `CROXY_WEB_SIZE`/`CROXY_WEB_SPARE`；高并发建议 `CROXY_WEB_SIZE=6`（详见 `ai_deploy.md`）。
- 如需接自己的静态上游代理，填 `CROXY_HOST/CROXY_PORT/CROXY_USER/CROXY_PASS`。

### 安全边界

- 接口只接受 `data:` / 裸 base64 / 公网 `http(s)` 图片输入；**不会把字符串当作本地文件路径读取**。
- 远程图片 URL 会做 SSRF 防护：拒绝内网/回环/链路本地地址、限制重定向，并要求响应确实是图片。
- 生成图片仅以受限文件名（`gen-*.jpg` 等）提供，且同样需要 API Key。

## 目录结构

```
duckai-stack/
├─ croxy/                 # 代理库（croxy.js / croxy-web.js）
├─ captcha/               # 验证码求解服务 + ONNX 模型 + requirements.txt
├─ duck-main/             # 主服务 + SDK 内核（src/）
├─ start.sh               # 唯一启动入口
├─ .env.example
├─ ai_deploy.md           # 给 AI 看的部署手册
└─ README.md
```

## 说明与免责声明

- 本项目仅用于学习与研究，请遵守 duck.ai 及所在地区的相关服务条款与法律法规。
- croxy 为第三方代理服务，其可用性不由本项目保证。
- 仓库内不包含任何真实代理账号、支付或 OAuth 密钥。

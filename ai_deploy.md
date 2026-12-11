# ai_deploy.md — 给 AI 的部署手册

> 给智能体/助手的操作说明。用户可能会说：
> 「按仓库 duckai-stack 的 ai_deploy.md 帮我部署好，并给我接口地址和访问方法」。
> 请严格按下面步骤执行，最后按「交付物」格式向用户汇报。

---

## 0. 部署目标

在一台 Linux 主机上启动两个常驻进程：

| 组件 | 目录 | 监听 | 作用 |
| --- | --- | --- | --- |
| 验证码求解 | `captcha/` | `127.0.0.1:9977` | 本地 ONNX 判鸭，仅供主服务调用 |
| 主服务 | `duck-main/` | `127.0.0.1:8899`（默认，可改） | OpenAI 兼容 chat + 图片生成 |

成功标志：`GET /health` 返回 `ok:true`，`GET /v1/models` 返回模型列表，且能完成一次对话和一次图片生成。

最终要交付给用户：
1. **Base URL**：`http://<公网IP或域名>:8899/v1`
2. **API Key**（若设置）
3. **可复制的 curl 示例**（chat + images）
4. **进程管理方式**（pm2 / systemd / docker）

---

## 1. 环境检查

依次执行，确认版本满足要求（Node ≥ 20，Python ≥ 3.9）：

```bash
node -v
npm -v
python3 --version
git --version
```

若缺少：

- Debian/Ubuntu：
  ```bash
  apt-get update
  apt-get install -y curl git python3 python3-pip build-essential
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
  ```
- Termux（Android）：
  ```bash
  pkg update
  pkg install -y nodejs-lts python git
  ```

---

## 2. 获取代码

```bash
cd /opt            # 或任意可写目录
git clone <REPO_URL> duckai-stack
cd duckai-stack
```

> `<REPO_URL>` 由用户提供。若用户在本机已有该目录，直接 `cd` 进去即可。

确认关键文件存在：

```bash
ls captcha/mobilenetv2-7.onnx captcha/duck_check.py duck-main/server.js croxy/index.js start.sh
```

如果 `captcha/mobilenetv2-7.onnx` 不存在（例如仓库用了 Git LFS），执行：

```bash
git lfs install && git lfs pull
```

---

## 3. 安装依赖

```bash
# Node 依赖（根目录使用 npm workspaces，会同时装好 croxy 和 duck-main）
npm install

# Python 依赖（验证码模型推理）
python3 -m pip install -r captcha/requirements.txt
```

验证 Python 依赖：

```bash
python3 -c "import onnxruntime, PIL, numpy; print('python deps ok')"
```

---

## 4. 配置

```bash
cp -n .env.example .env
```

**默认配置即可直接跑**（croxy 网页会话模式不需要代理账号）。按需修改 `.env`：

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `PORT` | 主服务端口 | `8899` |
| `HOST` | 监听地址（安全默认仅本机） | `127.0.0.1` |
| `API_KEY` | 鉴权 key；留空则自动生成并保存到 `data/api_key`，**认证始终开启** | 空 |
| `PUBLIC_BASE_URL` | 图片绝对 URL 的前缀，如 `http://1.2.3.4:8899` | 空 |
| `DUCK_MODEL` | 默认模型 | `gpt-6-luna` |
| `CAPTCHA_SOLVER` | 验证码服务地址（应只监听本机） | `http://127.0.0.1:9977/topk` |
| `MAX_CONCURRENCY` | 并发上游请求数 | `2` |
| `CROXY_WEB` | `1` 使用 croxy 网页会话池 | `1` |
| `CROXY_WEB_SIZE` | 预热的 croxy 会话数（并发大时调大） | `4` |
| `CROXY_WEB_SPARE` | 备用会话数 | `2` |
| `CROXY_WEB_PREWARM` | 启动时预热（`0` 关闭） | `1` |
| `CORS_ORIGIN` | CORS 允许来源 | `*` |

### 4.1 先询问用户并发量（AI 部署时必须做）

部署前先问用户：「预计同时有多少并发请求？」再按回答设置预热会话数：

| 并发档位 | `MAX_CONCURRENCY` | `CROXY_WEB_SIZE` | `CROXY_WEB_SPARE` |
| --- | --- | --- | --- |
| 低（1–2） | `2` | `2` | `1` |
| 中（3–4） | `4` | `4` | `2` |
| 高（5–8） | `8` | `6` | `3` |

`CROXY_WEB_SIZE` 是启动时预热的 croxy 网页会话数量；并发大时调大（例如到 6）能明显减少排队和首次等待。改完写入 `.env`：

```bash
sed -i 's/^CROXY_WEB_SIZE=.*/CROXY_WEB_SIZE=6/' .env
sed -i 's/^CROXY_WEB_SPARE=.*/CROXY_WEB_SPARE=3/' .env
sed -i 's/^MAX_CONCURRENCY=.*/MAX_CONCURRENCY=8/' .env
```

认证无需手动配置：首次启动会自动生成 key 并写入 `data/api_key`（权限 600）。若想自定义：

```bash
KEY="sk-$(openssl rand -hex 24)"
grep -q '^API_KEY=' .env && sed -i "s|^API_KEY=.*|API_KEY=${KEY}|" .env || echo "API_KEY=${KEY}" >> .env
```

启动后读取实际 key：

```bash
cat data/api_key
```

> 公网部署：默认只监听 `127.0.0.1`。若确需直接对外，把 `HOST` 改成 `0.0.0.0`（认证仍然强制），并强烈建议前面加 Nginx + TLS。若服务器有公网域名，同时设置 `PUBLIC_BASE_URL=https://your.domain`。

---

## 5. 启动

### 5.1 前台试跑（先验证能起来）

```bash
bash start.sh
```

看到类似输出即成功：

```
[start] captcha solver -> http://127.0.0.1:9977
[start] duck-main -> http://127.0.0.1:8899
duckai-api listening on http://127.0.0.1:8899
[auth] api key (...): sk-xxxx
```

按 `Ctrl+C` 停止，然后选择下面一种常驻方式。

### 5.2 方式 A：pm2（推荐，简单）

```bash
npm install -g pm2
pm2 start bash --name duckai-stack -- start.sh
pm2 save
pm2 startup            # 按提示执行它输出的命令，设置开机自启
pm2 logs duckai-stack  # 查看日志
```

### 5.3 方式 B：systemd

```bash
WORKDIR="$(pwd)"
NODE_BIN="$(command -v node)"
cat >/etc/systemd/system/duckai-stack.service <<EOF
[Unit]
Description=duckai-stack (OpenAI-compatible duck.ai gateway)
After=network.target

[Service]
Type=simple
WorkingDirectory=${WORKDIR}
Environment=PATH=$(dirname "${NODE_BIN}"):/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env bash ${WORKDIR}/start.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now duckai-stack
systemctl status duckai-stack --no-pager
journalctl -u duckai-stack -f
```

### 5.4 方式 C：Docker

```bash
cp -n .env.example .env
docker compose up -d --build
docker compose logs -f
```

### 5.5 方式 D：tmux（Termux / 临时调试，替代 nohup）

不要用 `nohup ... &`；用 tmux 更稳、可随时回到会话看日志：

```bash
tmux new-session -d -s duckai -c "$PWD" 'bash start.sh'
tmux attach -t duckai      # 进入看日志，Ctrl+b 再按 d 退出但不停止
tmux ls                    # 查看会话
tmux kill-session -t duckai
```

---

## 6. 验证（必须全部通过再交付）

认证始终开启，先取 key：

```bash
KEY=$(cat data/api_key)
```

```bash
# 1) 健康检查
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/health

# 2) 模型列表
curl -s -H "Authorization: Bearer $KEY" http://127.0.0.1:8899/v1/models
```

> 无 key 或不带 header 会返回 `401 invalid api key`，这是预期行为。

对话测试：

```bash
curl -s http://127.0.0.1:8899/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"用一句话介绍你自己"}]}'
```

流式测试：

```bash
curl -N http://127.0.0.1:8899/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-6-luna","stream":true,"messages":[{"role":"user","content":"数到5"}]}'
```

图片生成测试：

```bash
curl -s http://127.0.0.1:8899/v1/images/generations \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $KEY" \
  -d '{"model":"gpt-6-luna","prompt":"a cute duck on a pond, sunny day","n":1,"size":"1024x1024"}'
```

期望返回 `data:[{url:"..."}]`；若请求带 `"response_format":"b64_json"` 则返回 `b64_json`。

图片编辑测试（multipart 上传参考图；也支持 JSON 传 `image` 的 data URL / 公网 URL / base64）：

```bash
curl -s http://127.0.0.1:8899/v1/images/edits \
  -H "Authorization: Bearer $KEY" \
  -F "model=gpt-6-luna" \
  -F "prompt=把背景改成海边日落" \
  -F "image=@/path/to/input.jpg" \
  -F "n=1" \
  -F "size=1024x1024"
```

> `mask` 为尽力兼容模式：按遮罩做区域引导生成，再把结果回贴到原图（未遮罩区域保持原样）。默认按 OpenAI 语义（透明=可编辑）；若 mask 没有透明通道，则按亮度（白=可编辑）。可用 `mask_mode=alpha|luma|luma-inverse` 显式指定。

> 注意：上游是 duck.ai，验证码与代理偶发失败属正常现象。图片生成可能需要数十秒，首次更慢。若返回 5xx，查看日志（`pm2 logs` 或 `journalctl -u duckai-stack`）后重试。

### 用 OpenAI SDK 验证

```python
from openai import OpenAI
KEY = open("data/api_key").read().strip()
client = OpenAI(base_url="http://127.0.0.1:8899/v1", api_key=KEY)
print(client.chat.completions.create(
    model="gpt-6-luna",
    messages=[{"role": "user", "content": "hello"}],
).choices[0].message.content)
```

---

## 7. 开放端口 / 反代（公网）

默认只监听 `127.0.0.1`，无需开放端口。要对外提供服务，二选一：

- **推荐：Nginx 反代**（主服务保持 `HOST=127.0.0.1`，只对公网开放 80/443），追加：
- **直接暴露**（不推荐）：`.env` 改 `HOST=0.0.0.0` 后重启，并放行 TCP `8899`（`ufw allow 8899/tcp` 或云安全组）。认证已强制开启，但仍建议加 TLS。

Nginx 配置：

```nginx
location / {
    proxy_pass http://127.0.0.1:8899;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_buffering off;          # 流式必需
    proxy_read_timeout 300s;
}
```

并将 `PUBLIC_BASE_URL` 设为对外地址，重启服务。

---

## 8. 常见问题

| 现象 | 排查 |
| --- | --- |
| 启动报 `Cannot find module 'express'` | 在仓库根目录执行 `npm install`（不是子目录） |
| 所有请求 401 `invalid api key` | 带 `Authorization: Bearer $(cat data/api_key)`；key 由启动时自动生成 |
| 浏览器能开但外部访问不到 | 默认 `HOST=127.0.0.1`，需反代或改 `HOST=0.0.0.0` |
| 验证码求解报 `No module named onnxruntime` | `python3 -m pip install -r captcha/requirements.txt` |
| 对话 418 | 确认 `captcha` 进程在 9977：`curl 127.0.0.1:9977/health` |
| 图片一直 5xx / 内容策略 451 | 换提示词重试；查看日志确认是 croxy 还是上游拒绝 |
| 端口被占用 | 改 `.env` 的 `PORT` 后重启 |
| 首次请求很慢 | 正常，需预热 croxy 会话与 PoW |
| 流水线/容器内存不足 | 降低 `MAX_CONCURRENCY`、`CROXY_WEB_SIZE` |

查看进程与端口：

```bash
pm2 status                  # 或: tmux ls
ss -ltnp | grep -E '8899|9977'
```

---

## 9. 安全注意

- 认证始终开启；key 存于 `data/api_key`（600）或 `.env`。不要把 `.env`、`data/`、`duck-main/output/`、日志提交进仓库。
- 默认只监听 `127.0.0.1`。公网请用 Nginx/TLS 反代；如必须直接暴露，改 `HOST=0.0.0.0` 并确认所有请求都带 key。
- `captcha` 服务只监听 `127.0.0.1`，不要对公网开放 `9977`。
- 接口不会读取本机文件路径；远程图片 URL 有 SSRF 防护（拒绝内网/回环、禁止重定向、必须是图片）。

---

## 10. 交付物模板（向用户汇报时照此填写）

```
部署完成 ✅

Base URL : http://<host>:8899/v1
API Key  : <data/api_key 的内容>
模型     : gpt-6-luna（GET /v1/models 可查）
进程管理 : pm2 / systemd / docker（已开机自启）
监听方式 : 127.0.0.1（推荐反代）/ 0.0.0.0（直接暴露）

对话：
curl http://<host>:8899/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <KEY>' \
  -d '{"model":"gpt-6-luna","messages":[{"role":"user","content":"hello"}]}'

图片：
curl http://<host>:8899/v1/images/generations \
  -H 'Content-Type: application/json' \
  -H 'Authorization: Bearer <KEY>' \
  -d '{"model":"gpt-6-luna","prompt":"a cute duck","n":1,"size":"1024x1024"}'

OpenAI SDK：base_url=http://<host>:8899/v1, api_key=<KEY>
健康检查：curl http://<host>:8899/health
```

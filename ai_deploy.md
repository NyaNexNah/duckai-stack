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
| 主服务 | `duck-main/` | `0.0.0.0:8899`（可改） | OpenAI 兼容 chat + 图片生成 |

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
| `HOST` | 监听地址 | `0.0.0.0` |
| `API_KEY` | 设了就要求鉴权；留空不鉴权 | 空 |
| `PUBLIC_BASE_URL` | 图片绝对 URL 的前缀，如 `http://1.2.3.4:8899` | 空 |
| `DUCK_MODEL` | 默认模型 | `gpt-6-luna` |
| `CAPTCHA_SOLVER` | 验证码服务地址 | `http://127.0.0.1:9977/topk` |
| `MAX_CONCURRENCY` | 并发上游请求数 | `2` |
| `CROXY_WEB` | `1` 使用 croxy 网页会话池 | `1` |

建议为公网部署设置 `API_KEY`：

```bash
# 生成一个随机 key 并写入 .env
KEY="sk-$(openssl rand -hex 24)"
grep -q '^API_KEY=' .env && sed -i "s|^API_KEY=.*|API_KEY=${KEY}|" .env || echo "API_KEY=${KEY}" >> .env
echo "API_KEY=${KEY}"
```

> 若服务器有公网域名，建议同时设置 `PUBLIC_BASE_URL=https://your.domain`。

---

## 5. 启动

### 5.1 前台试跑（先验证能起来）

```bash
bash start.sh
```

看到类似输出即成功：

```
[start] captcha solver -> http://127.0.0.1:9977
[start] duck-main -> http://0.0.0.0:8899
duckai-api listening on http://0.0.0.0:8899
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

---

## 6. 验证（必须全部通过再交付）

```bash
# 1) 健康检查
curl -s http://127.0.0.1:8899/health

# 2) 模型列表
curl -s http://127.0.0.1:8899/v1/models
```

若设置了 `API_KEY`，后续请求都加：

```bash
-H "Authorization: Bearer $KEY"
```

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

> 注意：上游是 duck.ai，验证码与代理偶发失败属正常现象。图片生成可能需要数十秒，首次更慢。若返回 5xx，查看日志（`pm2 logs` 或 `journalctl -u duckai-stack`）后重试。

### 用 OpenAI SDK 验证

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8899/v1", api_key="<KEY或任意字符串>")
print(client.chat.completions.create(
    model="gpt-6-luna",
    messages=[{"role": "user", "content": "hello"}],
).choices[0].message.content)
```

> 未设置 `API_KEY` 时，SDK 的 `api_key` 仍需随便填一个非空值。

---

## 7. 开放端口 / 反代（公网）

- 若直接暴露：放行 TCP `8899`（`ufw allow 8899/tcp` 或云安全组）。
- 若用 Nginx 反代，追加：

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
| 验证码求解报 `No module named onnxruntime` | `python3 -m pip install -r captcha/requirements.txt` |
| `/health` 里 captcha 不通 / 对话 418 | 确认 `captcha` 进程在 9977：`curl 127.0.0.1:9977/health` |
| 图片一直 5xx / 内容策略 451 | 换提示词重试；查看日志确认是 croxy 还是上游拒绝 |
| 端口被占用 | 改 `.env` 的 `PORT` 后重启 |
| 首次请求很慢 | 正常，需预热 croxy 会话与 PoW |
| 流水线/容器内存不足 | 降低 `MAX_CONCURRENCY`、`CROXY_WEB_SIZE` |

查看进程与端口：

```bash
pm2 status
ss -ltnp | grep -E '8899|9977'
```

---

## 9. 安全注意

- 不要把 `.env`、`duck-main/output/`、日志提交进仓库。
- 公网部署务必设置 `API_KEY`，或只监听 `127.0.0.1` 交给反代。
- `captcha` 服务建议只监听 `127.0.0.1`，不要对公网开放 `9977`。

---

## 10. 交付物模板（向用户汇报时照此填写）

```
部署完成 ✅

Base URL : http://<host>:8899/v1
API Key  : <KEY 或「未启用」>
模型     : gpt-6-luna（GET /v1/models 可查）
进程管理 : pm2 / systemd / docker（已开机自启）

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

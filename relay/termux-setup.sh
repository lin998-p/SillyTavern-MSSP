#!/data/data/com.termux/files/usr/bin/bash
# 在 Termux（安卓）里一键装上 MSSP 中转并启动。
# 用法：
#   bash termux-setup.sh <你的MSSP密钥>
# 之后每次启动：
#   bash ~/mssp-relay.cjs 2>/dev/null || node ~/mssp-relay.cjs
set -e

KEY="${1:-}"
if [ -z "$KEY" ]; then
    echo "用法：bash termux-setup.sh <你的MSSP密钥>"
    echo "例如：bash termux-setup.sh ep_wWQuI1f_xxxxx"
    exit 1
fi

echo "== 安装 Node =="
pkg update -y
pkg install -y nodejs-lts curl

echo "== 下载中转脚本 =="
curl -L -o "$HOME/mssp-relay.cjs" https://raw.githubusercontent.com/lin998-p/SillyTavern-MSSP/main/relay/mssp-relay.cjs

echo "== 写入启动脚本 =="
cat > "$HOME/start-mssp.sh" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
export MSSP_KEY="$KEY"
termux-wake-lock 2>/dev/null || true
exec node "\$HOME/mssp-relay.cjs"
EOF
chmod +x "$HOME/start-mssp.sh"

echo "== 启动 =="
echo "以后每次用之前执行：bash ~/start-mssp.sh"
echo "TauriTavern 里地址填：http://127.0.0.1:8787/v1"
bash "$HOME/start-mssp.sh"
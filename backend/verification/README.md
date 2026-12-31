# 本地事实核验

独立分类器读取各条结论及其对应的逐字引文，输出支持、中性、矛盾三项分数。分类器无工具权限，不接收会话历史、完整网页或用户账号。Cortex 联网搜索不再调用该独立服务。单次高分不能证明回答正确。

服务使用 [MoritzLaurer/mDeBERTa-v3-base-mnli-xnli](https://huggingface.co/MoritzLaurer/mDeBERTa-v3-base-mnli-xnli)，在 CPU 上运行。将模型仓库中的 `model.safetensors`、`config.json`、`tokenizer.json`、`tokenizer_config.json` 和 `special_tokens_map.json` 放在本地模型目录。服务仅加载本地文件，不执行模型仓库的代码，启动时核对权重 SHA-256 和标签顺序。

在 Linux 上从仓库根目录启动独立进程，生产环境可由服务管理器托管。请用仅服务用户可访问的目录，Unix 套接字没有应用层认证。

```bash
python3 -m venv ~/.venvs/cortex-verifier
~/.venvs/cortex-verifier/bin/python -m pip install -r backend/verification/requirements.txt
export CORTEX_VERIFICATION_RUN_DIR="$HOME/.cache/cortex/verification/run"
install -d -m 700 "$CORTEX_VERIFICATION_RUN_DIR"
~/.venvs/cortex-verifier/bin/python backend/verification/service.py \
  "$HOME/.cache/cortex/verification/mdeberta-xnli" "$CORTEX_VERIFICATION_RUN_DIR/nli.sock"
```

在另一个终端执行连通性检查。示例中的第一组应支持，第二组应矛盾。

```bash
export CORTEX_VERIFICATION_RUN_DIR="$HOME/.cache/cortex/verification/run"
curl --fail --unix-socket "$CORTEX_VERIFICATION_RUN_DIR/nli.sock" \
  -H 'Content-Type: application/json' http://local/score \
  -d '[["The door is blue.","The door is blue."],["The door is blue.","The door is not blue."]]'
```

当前主机的 systemd 单元见 [cortex-verification.service](cortex-verification.service)。迁移时需检查 Python 解释器、服务代码和模型权重路径。

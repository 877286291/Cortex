"use client";

import {Modal} from "@heroui/react";
import {useEffect, useState} from "react";

import {skillsApi, type SkillInfo, type SkillVersion} from "../lib/api";

export function SkillVersions({skill, close, restored}: {
  skill: SkillInfo; close: () => void; restored: () => void;
}) {
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const version = versions[index];

  useEffect(() => {
    let active = true;
    skillsApi.versions(skill).then(rows => {
      if (active) setVersions(rows);
    }).catch(err => {
      if (active) setError(err.message);
    });
    return () => { active = false; };
  }, [skill]);

  async function restore() {
    if (!version?.id || !versions[0].digest || busy || !confirm("恢复此版本的指令和附件？当前版本会保留在历史中。")) return;
    setBusy(true);
    try {
      await skillsApi.rollback(skill, version.id, versions[0].digest);
      restored();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复失败");
      setBusy(false);
    }
  }

  return <Modal.Backdrop isOpen isDismissable={!busy} onOpenChange={open => {if (!open && !busy) close();}}>
    <Modal.Container>
      <Modal.Dialog className="sm:max-w-[620px]">
        <Modal.Header className="flex-row justify-between">
          <Modal.Heading className="break-all">版本历史 · /{skill.name}</Modal.Heading>
          <Modal.CloseTrigger isDisabled={busy} />
        </Modal.Header>
        <Modal.Body className="space-y-3 text-sm">
          {error && <p role="alert" className="text-danger">{error}</p>}
          {!version && !error && <p>读取版本中…</p>}
          {version && <>
            <select aria-label="选择版本" className="border-border bg-background w-full rounded-xl border p-3"
              value={index} disabled={busy} onChange={e => setIndex(Number(e.target.value))}>
              {versions.map((v, i) => <option key={v.id} value={i}>
                {i ? `历史版本 · 前 ${i} 版` : "当前版本"} · {new Date(v.timestamp).toLocaleString()}
              </option>)}
            </select>
            <p className="text-muted">保留最近 20 次备份。恢复只影响当前账号，已发布的版本保持不变。</p>
            <p className="font-medium wrap-anywhere">/{version.name} · {version.description}</p>
            <pre className="bg-default/50 max-h-64 overflow-auto rounded-xl p-4 text-sm wrap-anywhere whitespace-pre-wrap">{version.body}</pre>
            <p className="text-muted wrap-anywhere">文件 · {version.files.join("、")}</p>
          </>}
        </Modal.Body>
        <Modal.Footer>
          <button className="cortex-secondary" disabled={busy} onClick={close}>关闭</button>
          <button className="cortex-primary" disabled={busy || !version?.id} onClick={restore}>恢复此版本</button>
        </Modal.Footer>
      </Modal.Dialog>
    </Modal.Container>
  </Modal.Backdrop>;
}

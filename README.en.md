# Xinluo (心络) · dsh-xinluo

[中文](README.md) | English

A private notebook of taste and trade-offs for DeepSeek Harness (DSH).

The decisions you seal yourself become constraints that the agent must follow when relevant. Unsealed drafts (初拟) do not bind. There are also **未取** (an explicit rejection: it only stops the AI from proactively proposing it again) and **持中** (set aside, neither accepted nor rejected; there is currently no restore entry).

Runtime: DSH `^0.4.0-rc.1`. Currently only DSH is supported.

## Install

Install DSH 0.4.x, then add the plugin package from the DSH plugins page, or use the CLI:

```powershell
# Replace "default" with your DSH profile name
dsh plugin --profile default add dsh-xinluo

# Or install a local tarball (replace the path with its actual location)
dsh plugin --profile default add .\dsh-xinluo-0.3.8.tgz
```

The package name is `dsh-xinluo`. After installing, enable it on the plugins page. After updating the plugin, refresh the page if the UI does not change right away; if a new host API was added, disable and re-enable Xinluo in the plugins page, or restart DSH.

## How to use (a few steps)

1. Open Xinluo from the right sidebar or the composer entry. **Auto-draft is off on a fresh install**; click the green light to let it propose candidates from conversations. While on, each completed turn makes one extra model call (see “Privacy and data flow” below).
2. At the end of each turn, Xinluo writes the trade-offs worth keeping as **初拟** candidates. Click Seal to make one a heart-print, Not taken to reject it, or Hold to set it aside. Candidates never become constraints on their own.
3. Sealed heart-prints enter the graph. With auto-draft on (click the green light), a new sealing makes Xinluo scan sealed heart-prints and turn genuinely conflicting pairs into **照见** candidates: click For or Against to take that side; the other retires (old text and reason are kept), and the 照见 becomes a yearring. Dismiss retires both sides; 悬照 keeps it for later. In 进一言 you can write a new opinion in the card and it is re-judged automatically; the result also goes to **Conclusion candidates** and only takes effect when you click Seal. If you have no opinion, open the 进一言 fold on the right-panel 照见 card and click **没意见，请断**: AI decides, returns a conclusion candidate with its reasons, and it still only takes effect when you click Seal. AI can synthesize both positions into a new heart-print (**New standpoint**; both originals stay), or only add a qualification to the two positions (**Qualify**; no new heart-print, both originals stay). Qualify does not change the two original decisions; the qualified wording lives only in the conclusion summary, adds no heart-print, and is not in the always-on title digest. A New standpoint heart-print is read-only until you seal it; click Reopen if you are not satisfied.
4. Handwriting is always available: click “Write the first 心迹” or “Add another 心迹”, and fill in 心印 / 境 / 物 / 定见 / 别枝. After you write the heart-print and decision, AI fills 境 and 物 in the background and you can edit them; the project is inducted by AI too.
5. Settings are under **Plugins → Xinluo → Settings**: edge toggles, theme, three seal levels (且听 · wide / 记取 · standard / 莫违 · strict), language (Follow system / 中文 / English — picking 中文 or English switches both the interface and AI output text; Follow system keeps the interface on DSH’s language), and export backup.

## Privacy and data flow

All model calls use the model routes and auxiliary-model settings you configured in DSH. Xinluo connects to no other service and collects no telemetry. Data lives under `DSH_HOME/xinluo/` (`store.json`, `settings.json`, `pending/`, `backups/`); workspace files are never rewritten. It is local plaintext JSON, protected by the OS account and disk. The plugin's HTTP surface rejects browser requests with a foreign `Origin` or a `Sec-Fetch-Site` other than `same-origin` / `none`, and accepts only `application/json` for writes.

- **Always-on “taste memory”**: the **titles** of up to 12 sealed heart-prints and 12 未取 items are sent with every system prompt to the model used in the conversation. It is not controlled by the auto-draft switch; to stop it, disable or uninstall the plugin. Full decisions, alternatives and provenance are still fetched by the agent via `xinluo_recall` when needed.
- **Read-only recall `xinluo_recall`**: only when the agent calls it are the query and matching heart-prints (decision, alternatives, provenance, conclusions) sent to it; read-only, never writes to the notebook.
- **Auto-draft (off by default; click the green light to turn on)**: while on, each completed turn makes one extra call to the model used in that conversation (possibly cloud; you can set a separate route for `xinluo.capture` in DSH auxiliary-model settings), sending:
  - the turn's user and assistant text, and at most 900 characters of assistant reasoning across the turn;
  - the project / 境 / 物 vocabulary;
  - record ids, titles, projects, 境, 物 and the first 120 characters of the decision of at most the newest 80 sealed and 80 未取 heart-prints.
  Under the same switch, `xinluo.shine` scans up to the newest 80 sealed heart-prints after a sealing (or when the switch is turned on), sending record ids, title, project, 境, 物, the first 260 characters of the decision, and alternatives, plus titles and record ids of existing 照见 / yearrings / recently dismissed pairs and pending or settled conclusions (except dissolved ones) for de-duplication, to propose 照见 candidates.
- **Handwritten induction** (`xinluo.induct`): when you pause while writing and when you submit a seal, it makes one extra call to the current model, sending the heart-print, decision, alternatives, chosen scope and vocabulary (including aliases) being written; it returns JSON suggestions only and has no tool, session or file access.
- **进一言 re-judgment / 请断** (`xinluo.rejudge`): only when you submit 进一言 are both heart-prints' title, 境, project, 物, first 600 characters of the decision, alternatives, plus the 照见 title, original AI note and your new opinion sent to the model; when you click **没意见，请断**, the same two heart-prints, 照见 title and original AI note are sent, without a user opinion. It runs even when auto-draft is off.
- **Retry**: while auto-draft is on, only a thrown/timed-out extraction call or a mid-flight plugin stop keeps a truncated transcript (at most 7000 characters, including at most 900 characters of reasoning) under `DSH_HOME/xinluo/pending/` so it can resume on the next enable or reload. An empty reply, non-JSON reply, or reply with no valid extractable item is discarded for that turn without retry. It is cleared after a successful retry, after 7 days, after three consecutive failures, or when auto-draft is turned off. Stopping or uninstalling Xinluo **does not automatically delete** data under `DSH_HOME/xinluo` (including `pending/`); turning auto-draft off only clears `pending/`; to erase all data, delete that directory manually (turn auto-draft off first).

A full backup can be downloaded from the settings page (“Export full backup”), and an exported JSON can be imported (“Import full backup”). Before writing, import validates archive and settings entries by structural shape (referential integrity is not checked); an invalid backup is rejected as a whole without changing current data; the import limit is 8 MB. The current archive is saved before import; if writing settings fails, the previous archive is restored. The last 20 pre-write local backups are kept; a corrupt `store.json` is kept by content hash, then recovered from the latest valid backup.

## Hosts

Only DSH is supported today; Doubao and WorkBuddy are not adapted yet.

## Current limits

- Auto-draft candidates cannot be edited field by field; the 梅 theme graph has only 70 fixed slots, so nodes beyond 70 reuse slots and overlap, and paging is not done yet.
- Only the “梅” theme is open; other theme cards are placeholders marked “in development”.
- The three seal levels, 未取 wording and always-on digest rely on system prompts and tool instructions; they are constraints, not programmatic enforcement, and 100% compliance is not promised.
- Retired heart-prints' decision and alternatives are not recalled as standalone records; settled conclusion summaries may mention retired titles.

## License and assets

MIT. Both the “梅” theme background and the overview image use *Ink Plum* by Wang Mian (Yuan dynasty; public domain, Wikimedia Commons); the poem, colophons and seals are kept intact, scaled to 1600×989 WebP / JPG. No other images are included.

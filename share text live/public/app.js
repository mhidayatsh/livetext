// Storage access can throw in restricted browser contexts. Keep unsaved choices
// in this tab so blocked storage never prevents a secure room from opening.
const preferences = (() => {
  const fallback = new Map();
  return {
    getItem(key) {
      if (fallback.has(key)) return fallback.get(key);
      try { return window.localStorage.getItem(key); } catch { return null; }
    },
    setItem(key, value) {
      try { window.localStorage.setItem(key, value); fallback.delete(key); return true; }
      catch { fallback.set(key, String(value)); return false; }
    },
    removeItem(key) {
      try { window.localStorage.removeItem(key); fallback.delete(key); }
      catch { fallback.set(key, null); }
    }
  };
})();

// JS viewport hacks removed in favor of standard CSS position: fixed; inset: 0;
// which natively handles iOS/Android keyboard shifts without jumping or lagging.

const statusDot = document.querySelector("#status-dot");
const connectionLabel = document.querySelector("#connection-label");
const nameInput = document.querySelector("#name-input");
const saveNameButton = document.querySelector("#save-name");
const messageForm = document.querySelector("#message-form");
const messageInput = document.querySelector("#message-input");
const expirySelect = document.querySelector("#expiry-select");
const charCount = document.querySelector("#char-count");
const shareButton = document.querySelector("#share-button");
const messagesEl = document.querySelector("#messages");
const messageCount = document.querySelector("#message-count");
const copyAllButton = document.querySelector("#copy-all");
const clearRoomButton = document.querySelector("#clear-room");
const pwModal = document.getElementById("pw-modal");
const pwInput = document.getElementById("pw-input");
const pwConfirm = document.getElementById("pw-confirm");
const pwCancel = document.getElementById("pw-cancel");
const pwToggle = document.getElementById("pw-toggle");
const pwEyeIcon = document.getElementById("pw-eye-icon");
const pwModalTitle = document.getElementById("pw-modal-title");
const pwModalDesc = document.getElementById("pw-modal-desc");
const pwModalLabel = document.getElementById("pw-modal-label");
const pwModalX = document.getElementById("pw-modal-x");
const typingPreviews = document.querySelector("#typing-previews");
const peopleCount = document.querySelector("#people-count");
const peopleList = document.querySelector("#people-list");
const launchNotice = document.querySelector("#launch-notice");
const roomLink = document.querySelector("#room-link");
const copyLinkButton = document.querySelector("#copy-link");
const newRoomButton = document.querySelector("#new-room");
const defaultRoomButton = document.querySelector("#default-room");
const roomLabel = document.querySelector("#room-label");
const livePreview = document.querySelector("#live-preview");
const livePreviewText = livePreview.querySelector("p:last-child");
const draftStatus = document.querySelector("#draft-status") || {};
const toast = document.querySelector("#toast");
const template = document.querySelector("#message-template");
const showQrBtn = document.querySelector("#show-qr-btn");
const qrModal = document.querySelector("#qr-modal");
const closeQrModal = document.querySelector("#close-qr-modal");
const qrcodeContainer = document.querySelector("#qrcode-container");
const SPINNER_SVG = `<svg class="btn-spinner" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="10" stroke-opacity="0.25"/><path d="M12 2a10 10 0 0 1 10 10"/></svg>`;
const DEFAULT_SEND_ICON = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>`;

// Theme & Notification Elements
const notifToggle = document.getElementById("notif-toggle");

if (launchNotice) {
  if (window.location.protocol === "file:") {
    launchNotice.innerHTML = `<strong>Open this app through the local server.</strong><span>Run <code>npm start</code>, then open <code>http://127.0.0.1:3000</code>.</span>`;
    launchNotice.hidden = false;
  } else {
    launchNotice.hidden = true;
  }
}

// New elements for UI overhaul
const sidebar = document.getElementById("sidebar");
const toggleSidebarBtn = document.getElementById("toggle-sidebar");
const closeSidebarBtn = document.getElementById("close-sidebar");
const sidebarOverlay = document.getElementById("sidebar-overlay");
const boardMenuBtn = document.getElementById("board-menu-btn");
const boardMenu = document.getElementById("board-menu");
const boardScrollArea = document.getElementById("board-scroll-area");
const mobileRoomName = document.getElementById("mobile-room-name");
const exportRoomButton = document.getElementById("export-room");
const exportRoomMdButton = document.getElementById("export-room-md");

// Reply and Pin Elements
const replyBanner = document.getElementById("reply-banner");
const replyAuthor = document.getElementById("reply-author");
const replySnippet = document.getElementById("reply-snippet");
const cancelReplyBtn = document.getElementById("cancel-reply");

const pinnedBanner = document.getElementById("pinned-banner");
const pinnedAuthor = document.getElementById("pinned-author");
const pinnedSnippet = document.getElementById("pinned-snippet");
const pinnedTag = document.getElementById("pinned-tag");
const prevPinnedBtn = document.getElementById("prev-pinned");
const nextPinnedBtn = document.getElementById("next-pinned");
const pinnedJumpTrigger = document.getElementById("pinned-jump-trigger");
const closePinnedBtn = document.getElementById("close-pinned");

// Attachment Elements
const attachButton = document.getElementById("attach-button");
const attachPhotoBtn = document.getElementById("attach-photo-btn");
const fileInput = document.getElementById("file-input");
const imageInput = document.getElementById("image-input");
const attachmentPreview = document.getElementById("attachment-preview");
const attachmentThumb = document.getElementById("attachment-thumb");
const attachmentName = document.getElementById("attachment-name");
const attachmentBadge = document.getElementById("attachment-badge");
const attachmentDetails = document.getElementById("attachment-details");
const removeAttachmentBtn = document.getElementById("remove-attachment");
let voiceRecMode = "idle"; // idle | recording

// Lightbox Elements
const lightbox = document.getElementById("lightbox");
const lightboxCloseBtn = document.getElementById("lightbox-close");

if (lightboxCloseBtn) {
  lightboxCloseBtn.addEventListener('click', () => {
    lightbox.classList.add('hidden');
  });
}
if (lightbox) {
  lightbox.addEventListener('click', (e) => {
    if (e.target === lightbox) {
      lightbox.classList.add('hidden');
    }
  });
}

function openImageLightbox(attachmentData) {
  if (!attachmentData?.data) return;
  const lightboxEl = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightbox-img");
  const lightboxDownload = document.getElementById("lightbox-download");
  const lightboxCopy = document.getElementById("lightbox-copy");
  const lightboxShare = document.getElementById("lightbox-share");
  if (!lightboxEl || !lightboxImg) return;

  lightboxImg.src = attachmentData.data;
  lightboxImg.alt = attachmentData.name || "Image preview";

  if (lightboxCopy) {
    lightboxCopy.onclick = async () => {
      await copyImageToClipboard(attachmentData.data, lightboxCopy);
    };
  }
  if (lightboxShare) {
    lightboxShare.onclick = async () => {
      await shareFileAttachment(attachmentData, lightboxShare);
    };
  }
  if (lightboxDownload) {
    lightboxDownload.onclick = async () => {
      await triggerAttachmentDownload(attachmentData);
    };
  }

  lightboxEl.classList.remove("hidden");
}



function detectCodeLanguage(text) {
  if (!text || typeof text !== 'string') return null;

  // Sample first 2,500 chars to avoid regex catastrophic backtracking / mobile UI freezing on large text
  const sample = text.length > 2500 ? text.slice(0, 2500) : text;

  // 1. JavaScript / TypeScript (check before Python to disambiguate ES6 imports)
  const jsPatterns = [
    /(?:^|\n)\s*(?:const|let|var)\s+[a-zA-Z_$]\w*\s*=/,
    /(?:^|\n)\s*function(?:\s+[a-zA-Z_$]\w*)?\s*\(/,
    /(?:^|\n)\s*import\s+.*(?:from\s+['"]|['"];?$)/,
    /(?:^|\n)\s*export\s+(?:default|const|let|var|function|class|\{)/,
    /(?:^|\n)\s*console\.(?:log|error|warn|info|debug)\s*\(/,
    /(?:^|\n)\s*(?:interface|type)\s+[A-Z]\w*\s*(?:=|\{)/,
    /(?:^|\n)\s*=>\s*\{?/
  ];
  if (jsPatterns.some(p => p.test(sample))) return 'javascript';

  // 2. Dart / Flutter patterns (check before Python because Dart uses @override annotations)
  const dartPatterns = [
    /import\s+['"]package:flutter\//,
    /import\s+['"]package:[a-zA-Z0-9_]+\/[a-zA-Z0-9_.]+\.dart['"]/,
    /\b(?:StatelessWidget|StatefulWidget|BuildContext|Widget\s+build|runApp|setState\s*\()/
  ];
  if (dartPatterns.some(p => p.test(sample))) return 'dart';

  // 3. Python patterns
  const pythonPatterns = [
    /^\s*#!\/(?:usr\/)?bin\/(?:env\s+)?python(?:3(?:\.\d+)?)?\b/,
    /(?:^|\n)\s*(?:import\s+[a-zA-Z0-9_.]+(?:\s*,\s*[a-zA-Z0-9_.]+)*(?:\s+as\s+[a-zA-Z0-9_]+)?|from\s+[a-zA-Z0-9_.]+\s+import)/,
    /(?:^|\n)\s*(?:async\s+)?def\s+[a-zA-Z_]\w*\s*\([^)]*\)\s*(?:->\s*[^:]+)?\s*:/,
    /(?:^|\n)\s*class\s+[a-zA-Z_]\w*(?:\([^)]*\))?\s*:/,
    /(?:^|\n)\s*(?:elif|while|for)\s+.*:\s*$/m,
    /(?:^|\n)\s*try\s*:\s*$/m,
    /(?:^|\n)\s*except(?:\s+[\w\s,]+)?\s*:/,
    /(?:^|\n)\s*finally\s*:\s*$/m,
    /(?:^|\n)\s*if\s+__name__\s*==\s*['"]__main__['"]\s*:/,
    /(?:^|\n)\s*print\s*\(/,
    /(?:^|\n)\s*@\w+(?:\(.*\))?\s*$/m,
    /(?:^|\n)\s*with\s+.*(?:\s+as\s+\w+)?\s*:\s*$/m,
    /(?:^|\n)\s*lambda\s+[^:]+:/,
    /(?:^|\n)\s*[a-zA-Z_]\w*\s*=\s*(?:\{|\[|pd\.|np\.|plt\.|tf\.|torch\.)/
  ];
  if (pythonPatterns.some(p => p.test(sample))) return 'python';

  // 3. HTML / XML
  if (/^\s*<!DOCTYPE\s+html>/i.test(sample) || /^\s*<(?:html|head|body|div|span|p|a|ul|ol|li|table|form|button|input|script|style)[\s>]/i.test(sample)) {
    return 'html';
  }

  // 4. PHP
  if (/^\s*<\?php/i.test(sample)) return 'php';

  // 5. C / C++
  if (/(?:^|\n)\s*#include\s+[<"][a-zA-Z0-9_./]+[>"]/.test(sample) || /(?:^|\n)\s*(?:int|void)\s+main\s*\([^)]*\)\s*\{/.test(sample)) {
    return 'cpp';
  }

  // 6. SQL
  if (/(?:^|\n)\s*(?:SELECT\s+[\s\S]+?\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE)\b/i.test(sample)) {
    return 'sql';
  }

  // 7. Bash / Shell
  const bashPatterns = [
    /^\s*#!\/(?:usr\/)?bin\/(?:env\s+)?(?:bash|sh|zsh)/,
    /(?:^|\n)\s*(?:npm\s+(?:run|install|i|test|build)|yarn\s+|pnpm\s+|pip\s+install|cargo\s+|git\s+[a-z]+|docker\s+[a-z]+|kubectl\s+|curl\s+-|wget\s+)/,
    /(?:^|\n)\s*(?:echo\s+["']|export\s+[A-Z_]+=)/
  ];
  if (bashPatterns.some(p => p.test(sample))) return 'bash';

  // 8. JSON
  if (/^\s*[\{\[][\s\S]*["'][a-zA-Z0-9_-]+["']\s*:\s*[\s\S]*[\}\]]\s*$/.test(sample.trim())) {
    return 'json';
  }

  // 9. Go
  if (/(?:^|\n)\s*package\s+[a-z0-9_]+/.test(sample) || /(?:^|\n)\s*func\s+(?:\([^)]+\)\s+)?[a-zA-Z_]\w*\s*\(/.test(sample)) {
    return 'go';
  }

  // 10. Rust
  if (/(?:^|\n)\s*(?:fn\s+main|pub\s+fn|let\s+mut|impl\b|use\s+std::)/.test(sample)) {
    return 'rust';
  }

  // 11. CSS
  if (/(?:^|\n)\s*(?:[.#]?[a-zA-Z0-9_:-]+|\*)\s*\{\s*[\n\r]\s*[a-zA-Z-]+:\s*[^;]+;/.test(sample)) {
    return 'css';
  }

  // Fallback: character density heuristic for other languages
  if (sample.split('\n').length >= 2) {
    const specialChars = (sample.match(/[{}[\]();=<>]/g) || []).length;
    if (specialChars / sample.length > 0.05) {
      return ''; // generic code block (will use highlightAuto)
    }
  }

  return null;
}

let markedRendererConfigured = false;

function escapeAttr(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function splitHighlighted(html) {
  if (!html) return [' '];
  const lines = html.split(/\r?\n/);
  let openTags = [];
  return lines.map((line) => {
    let prefix = openTags.join('');
    const tagRegex = /<\/?([a-z0-9_-]+)(?:\s+[^>]*?)?>/gi;
    let match;
    while ((match = tagRegex.exec(line)) !== null) {
      const fullTag = match[0];
      if (fullTag.startsWith('</')) {
        openTags.pop();
      } else if (!fullTag.endsWith('/>')) {
        openTags.push(fullTag);
      }
    }
    let suffix = openTags.map(t => {
      const name = t.match(/<([a-z0-9_-]+)/i)[1];
      return `</${name}>`;
    }).reverse().join('');
    const content = prefix + line + suffix;
    return content === '' ? ' ' : content;
  });
}

const codeSnippetStore = new Map();
let codeSnippetSeq = 0;

function highlightAndBuildCodeLines(codeStr, langToUse, startLineIndex = 0) {
  let highlighted = '';
  if (window.hljs && langToUse) {
    try {
      highlighted = hljs.highlight(codeStr, { language: langToUse }).value;
    } catch (_) {
      highlighted = String(codeStr).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
  } else {
    highlighted = String(codeStr).replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  const lines = splitHighlighted(highlighted);
  return lines.map((lineHtml, i) =>
    `<div class="code-line"><span class="line-num" aria-hidden="true">${startLineIndex + i + 1}</span><span class="line-code">${lineHtml}</span></div>`
  ).join('');
}

function isSingleHashComment(trimmedLine) {
  return /^#(?!#)/.test(trimmedLine);
}

function hasMarkdownProseMarkers(paragraph) {
  const trimmed = paragraph.trim();
  if (!trimmed) return false;
  if (/^(?:---+|\*\*\*+|===+)\s*$/.test(trimmed)) return true;
  return /^#{2,6}\s+\S/.test(trimmed) && !/(?:^|\n)\s*(?:import\s+|from\s+\S+\s+import|def\s+|class\s+|print\s*\(|const\s+|let\s+|var\s+)/.test(trimmed);
}

function isLikelyCodeLine(rawLine) {
  const line = rawLine.trim();
  if (!line) return false;
  return (
    /^(?:import\s+[a-zA-Z0-9_.]+|from\s+[a-zA-Z0-9_.]+\s+import\b)/.test(line) ||
    /^(?:async\s+)?(?:def|class)\s+[a-zA-Z_]\w*/.test(line) ||
    /^[a-zA-Z_$][\w.]*\s*=\s*[^=]/.test(line) ||
    /^[a-zA-Z_$][\w.]*\([^)]*(?:\);?|$)/.test(line) ||
    /^[\}\]\)]+[,;]?$/.test(line) ||
    /^["'][^"']+["']\s*:\s*/.test(line) ||
    /^["'][^"']+["']\s*(?:,\s*["'][^"']+["'])+,?$/.test(line) ||
    /^(?:return|yield|raise|pass|break|continue)\b/.test(line) ||
    /^(?:if|elif|else|for|while|with|try|except|finally)\b.*:\s*$/.test(line) ||
    /^(?:const|let|var|function|export)\b/.test(line) ||
    /^@\w+/.test(line) ||
    /^\/\/.*|^\/\*|\*\//.test(line)
  );
}

function isStandaloneCommentParagraph(paragraph) {
  const nonEmpty = paragraph.split('\n').map(l => l.trim()).filter(Boolean);
  return nonEmpty.length > 0 && nonEmpty.every(isSingleHashComment);
}

function isLikelyCodeParagraph(paragraph, inCodeRun = false) {
  if (!paragraph || !paragraph.trim() || hasMarkdownProseMarkers(paragraph)) return false;

  let codeLines = 0;
  let proseLines = 0;
  let commentLines = 0;

  for (const rawLine of paragraph.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (isSingleHashComment(line)) {
      commentLines++;
      continue;
    }
    if (isLikelyCodeLine(rawLine)) {
      codeLines++;
    } else if (/^\s*[-*+]\s+\S/.test(rawLine) || /^\s*\d+\.\s+\S/.test(rawLine) || /^#{2,6}\s/.test(line)) {
      proseLines++;
    } else if (/^\s{2,}\S/.test(rawLine) && inCodeRun) {
      codeLines++;
    } else if (!/[=(){}[\];<>\\]/.test(line)) {
      proseLines++;
    }
  }

  if (proseLines > 0) return false;
  if (detectCodeLanguage(paragraph) !== null) return true;
  return codeLines >= 2 || (codeLines >= 1 && (commentLines >= 1 || inCodeRun));
}

function findFirstCodeLineIndex(lines) {
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (isLikelyCodeLine(lines[i])) {
      // Preserve an adjacent # comment right above the first code line
      return (i > 0 && isSingleHashComment(lines[i - 1].trim())) ? i - 1 : i;
    }
    if (isSingleHashComment(t) || /[=(){}[\];<>\\]/.test(t)) return i;
  }
  return -1;
}

function splitLeadingProse(text, checkBodyFn) {
  const lines = text.split('\n');
  const splitIdx = findFirstCodeLineIndex(lines);
  if (splitIdx > 0) {
    const head = lines.slice(0, splitIdx).join('\n');
    const tail = lines.slice(splitIdx).join('\n');
    if (checkBodyFn(tail)) return { head, tail };
  }
  return { head: null, tail: text };
}

function formatFencedBlock(codeText, explicitLang = null) {
  const trimmed = codeText.replace(/^\n+|\n+$/g, '');
  const lang = explicitLang || detectCodeLanguage(trimmed) || (/(?:^|\n)\s*#(?![#])/.test(trimmed) ? 'python' : '');
  return '```' + lang + '\n' + trimmed + '\n```';
}

// Repairs stray closing fences (e.g. missing top ```python leaving an orphan ``` before ```python)
function repairOrphanCodeFences(rawText, depth = 0) {
  if (!rawText || depth >= 5 || !rawText.includes('```')) return rawText;
  const lines = rawText.split('\n');
  const fences = [];
  let inLongFence = false;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(`{3,})([a-zA-Z0-9_+-]*)\s*$/);
    if (!m) continue;
    if (m[1].length >= 4) { inLongFence = !inLongFence; continue; }
    if (!inLongFence) fences.push({ lineIdx: i, lang: m[2] || '' });
  }

  let openFencePos = -1;
  for (let f = 0; f < fences.length; f++) {
    if (openFencePos === -1) { openFencePos = f; continue; }
    const openFence = fences[openFencePos];
    const cur = fences[f];

    // Untagged opener swallowing a tagged fence ahead indicates an orphan closing fence above code
    if (openFence.lang === '' && cur.lang !== '' && f + 1 < fences.length) {
      let pEnd = openFence.lineIdx - 1;
      const minBound = openFencePos > 0 ? fences[openFencePos - 1].lineIdx + 1 : 0;
      let codeStart = -1;
      while (pEnd >= minBound) {
        while (pEnd >= minBound && !lines[pEnd].trim()) pEnd--;
        if (pEnd < minBound) break;
        let pStart = pEnd;
        while (pStart > minBound && lines[pStart - 1].trim()) pStart--;
        const para = lines.slice(pStart, pEnd + 1).join('\n');
        if (isLikelyCodeParagraph(para, true) || isStandaloneCommentParagraph(para)) {
          codeStart = pStart;
          pEnd = pStart - 1;
        } else {
          break;
        }
      }
      if (codeStart !== -1) {
        const detected = detectCodeLanguage(lines.slice(codeStart, openFence.lineIdx).join('\n')) || '';
        lines.splice(codeStart, 0, '```' + detected);
        return repairOrphanCodeFences(lines.join('\n'), depth + 1);
      }
    }
    if (cur.lang === '') openFencePos = -1;
  }
  return lines.join('\n');
}

function wrapUnfencedSegment(segment) {
  if (!segment || !segment.trim()) return segment;

  const wholeLang = detectCodeLanguage(segment);
  const hasMdMarker = /(?:^|\n)\s*(?:---+|\*\*\*+|===+)\s*(?:\n|$)|(?:^|\n)\s*#{2,6}\s+\S/.test(segment);
  if (wholeLang && !hasMdMarker) {
    const { head, tail } = splitLeadingProse(segment, (body) => Boolean(detectCodeLanguage(body)));
    if (head) return head + '\n' + formatFencedBlock(tail);
    return formatFencedBlock(segment, wholeLang);
  }

  const tokens = [];
  for (const part of segment.split(/(\n[ \t]*\n+)/)) {
    if (!part) continue;
    if (/^\n[ \t]*\n+$/.test(part)) {
      tokens.push({ isGap: true, text: part });
      continue;
    }
    if (hasMarkdownProseMarkers(part)) {
      tokens.push({ isGap: false, isCode: false, isStandaloneComment: false, text: part });
      continue;
    }
    const { head, tail } = splitLeadingProse(part, (body) => isLikelyCodeParagraph(body, false));
    if (head) {
      tokens.push({ isGap: false, isCode: false, isStandaloneComment: false, text: head });
      tokens.push({ isGap: true, text: '\n' });
    }
    tokens.push({
      isGap: false,
      isCode: head ? true : isLikelyCodeParagraph(tail, false),
      isStandaloneComment: isStandaloneCommentParagraph(tail),
      text: tail
    });
  }

  let inRun = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.isGap) continue;
    if (tok.isCode) {
      inRun = true;
    } else if (tok.isStandaloneComment && inRun) {
      let nextCode = false;
      for (let j = i + 1; j < tokens.length; j++) {
        if (!tokens[j].isGap) {
          nextCode = tokens[j].isCode || isLikelyCodeParagraph(tokens[j].text, true);
          break;
        }
      }
      if (nextCode) tok.isCode = true;
      else inRun = false;
    } else if (inRun && isLikelyCodeParagraph(tok.text, true)) {
      tok.isCode = true;
    } else {
      inRun = false;
    }
  }

  const out = [];
  for (let i = 0; i < tokens.length;) {
    if (tokens[i].isGap || !tokens[i].isCode) {
      out.push(tokens[i++].text);
      continue;
    }
    let lastCode = i;
    for (let end = i; end + 1 < tokens.length;) {
      if (tokens[end + 1].isGap) {
        if (end + 2 < tokens.length && tokens[end + 2].isCode) {
          end += 2;
          lastCode = end;
          continue;
        }
        break;
      }
      if (tokens[end + 1].isCode) {
        end++;
        lastCode = end;
        continue;
      }
      break;
    }
    out.push(formatFencedBlock(tokens.slice(i, lastCode + 1).map(t => t.text).join('')));
    i = lastCode + 1;
  }
  return out.join('');
}

function autoFenceCodeInText(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const repaired = repairOrphanCodeFences(rawText.replace(/\r\n/g, '\n'));
  const segments = [];
  let buf = [];
  let activeFenceTicks = 0;

  const flush = (isFenced) => {
    if (buf.length > 0) {
      segments.push({ isFenced, text: buf.join('\n') });
      buf = [];
    }
  };

  for (const line of repaired.split('\n')) {
    const m = line.match(/^\s*(`{3,})([a-zA-Z0-9_+-]*)\s*$/);
    if (m) {
      const tickLen = m[1].length;
      if (activeFenceTicks === 0) {
        flush(false);
        activeFenceTicks = tickLen;
        buf.push(line);
        continue;
      }
      if (tickLen >= activeFenceTicks && !m[2]) {
        buf.push(line);
        flush(true);
        activeFenceTicks = 0;
        continue;
      }
    }
    buf.push(line);
  }
  flush(activeFenceTicks > 0);

  return segments.map(seg => (seg.isFenced ? seg.text : wrapUnfencedSegment(seg.text))).join('\n');
}

function parseMarkdown(text) {
  if (!window.marked || !window.DOMPurify) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }
  
  if (!markedRendererConfigured) {
    const renderer = new marked.Renderer();
    renderer.html = function(token) {
      const htmlStr = typeof token === 'string' ? token : (token.text || token.raw || "");
      return String(htmlStr).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    };

    renderer.code = function(codeOrToken, lang) {
      const code = typeof codeOrToken === 'string' ? codeOrToken : (codeOrToken.text || '');
      const rawLang = typeof codeOrToken === 'string' ? (lang || '') : (codeOrToken.lang || '');
      const label = rawLang.trim().toLowerCase().split(/\s+/)[0];
      const cleanLang = /^[a-z0-9_+#-]{1,32}$/.test(label) ? label : '';

      const langAliases = {
        py: 'python',
        python3: 'python',
        py3: 'python',
        js: 'javascript',
        ts: 'typescript',
        sh: 'bash',
        shell: 'bash',
        zsh: 'bash',
        golang: 'go',
        yml: 'yaml',
        rb: 'ruby',
        cs: 'csharp',
        'c++': 'cpp',
        h: 'c',
        hpp: 'cpp',
        html: 'xml',
        htm: 'xml',
        md: 'markdown',
        dart: 'dart',
        flutter: 'dart'
      };
      const language = Object.hasOwn(langAliases, cleanLang) ? langAliases[cleanLang] : cleanLang;

      let finalLang = language;
      if (!finalLang) {
        finalLang = detectCodeLanguage(code) || '';
      }
      let langToUse = null;

      if (window.hljs) {
        try {
          langToUse = finalLang && hljs.getLanguage(finalLang) ? finalLang : null;
          if (!langToUse) {
            // Sample first 1,200 chars for auto-detection to prevent mobile CPU freezing on large inputs
            const sample = code.length > 1200 ? code.slice(0, 1200) : code;
            const auto = hljs.highlightAuto(sample);
            if (auto.language && hljs.getLanguage(auto.language)) {
              langToUse = auto.language;
              finalLang = auto.language;
            }
          }
        } catch (_) {}
      }

      const displayLang = finalLang ? (finalLang === 'xml' ? 'HTML' : finalLang.toUpperCase()) : 'CODE';
      const finalClass = finalLang ? `language-${finalLang}` : '';

      const cleanCode = code.replace(/\r\n/g, '\n').replace(/\n+$/, '');
      const rawLines = cleanCode.split('\n');
      const lineCount = rawLines.length;
      const isCollapsible = lineCount > 15;
      const wrapperClasses = `code-block-wrapper${isCollapsible ? ' is-collapsible is-collapsed' : ''}`;

      // SMART VIRTUAL HYBRID CODE SCROLLING:
      // Code <= 80 lines renders completely upfront for instant in-box scrolling (0.1ms).
      // Code > 80 lines renders initial 60 lines (0.2ms), then seamlessly loads subsequent
      // chunks as user scrolls inside the box (infinite scroll), or all at once on "Expand".
      let snippetId = "";
      let isTruncated = false;
      let codeLinesHtml = "";

      if (lineCount > 80) {
        isTruncated = true;
        snippetId = "cs-" + (++codeSnippetSeq);
        codeSnippetStore.set(snippetId, {
          code: cleanCode,
          rawLines,
          lang: langToUse,
          lineCount,
          renderedCount: 60,
          finalLang,
          _loading: false
        });
        if (codeSnippetStore.size > 500) {
          const firstKey = codeSnippetStore.keys().next().value;
          codeSnippetStore.delete(firstKey);
        }
        const initialChunk = rawLines.slice(0, 60).join('\n');
        codeLinesHtml = highlightAndBuildCodeLines(initialChunk, langToUse, 0);
      } else {
        codeLinesHtml = highlightAndBuildCodeLines(cleanCode, langToUse, 0);
      }

      const expandBtnHtml = isCollapsible
        ? `<button type="button" class="code-expand-btn" aria-label="Expand code block" title="Expand full code"><span class="code-expand-icon">▾</span> <span class="code-expand-text">Expand full code (${lineCount} lines)</span></button>`
        : '';

      const attrCode = (!isTruncated || cleanCode.length < 3000) ? ` data-code="${escapeAttr(cleanCode)}"` : '';
      const attrSnippetId = snippetId ? ` data-code-id="${snippetId}"` : '';
      const attrTruncated = isTruncated ? ` data-truncated="true"` : '';

      return `<div class="${wrapperClasses}"${attrCode}${attrSnippetId}${attrTruncated} data-lines="${lineCount}"><div class="code-header"><span class="code-lang">${displayLang}<span class="code-line-count">• ${lineCount} ${lineCount === 1 ? 'line' : 'lines'}</span></span><div class="code-header-actions"><button type="button" class="code-wrap-btn" title="Toggle word wrap" aria-label="Toggle word wrap">Wrap</button><button type="button" class="code-copy-btn" title="Copy code" aria-label="Copy code">Copy</button></div></div><div class="code-container hljs ${finalClass}">${codeLinesHtml}</div>${expandBtnHtml}</div>`;
    };

    marked.setOptions({ renderer: renderer });
    markedRendererConfigured = true;
  }
  
  const processText = autoFenceCodeInText(text || "");

  let rawHtml;
  try { rawHtml = marked.parse(processText, { breaks: true, gfm: true }); }
  catch { return escapeAttr(text); }
  return DOMPurify.sanitize(rawHtml, { ADD_TAGS: ['button', 'span'], ADD_ATTR: ['type', 'class', 'title', 'aria-label', 'aria-hidden', 'data-code', 'data-lines', 'data-md-action', 'data-code-id', 'data-truncated'] });
}

let socket;
let clientId = "";
let clientTabId = "";
let isAdmin = false;
let messages = [];
let historySyncPending = false;
let attachmentObserver = null;
const observedAttachments = new WeakMap();
const attachmentRequests = new Map();
function dataSaverEnabled() {
  try { return preferences.getItem('shareli-data-saver') === 'on'; } catch { return false; }
}
const attachmentKey = (room, message) => JSON.stringify([room, message.id, message.updatedAt]);
const attachmentLoader = window.ShareliAttachments.createLoader({
  canRun: () => !document.hidden && socket?.readyState === WebSocket.OPEN,
  changed: refreshAttachmentStatuses
});
function refreshAttachmentStatuses() {
  for (const card of messagesEl.querySelectorAll('.attachment-preview[data-transfer-key]')) {
    const state = attachmentLoader.state(card.dataset.transferKey);
    const button = card.querySelector('.load-attachment');
    const status = card.querySelector('.attachment-hint');
    const failed = state?.state === 'failed';
    const manual = dataSaverEnabled() && !state;
    button.hidden = !failed && !manual;
    button.disabled = !failed && !manual;
    button.textContent = failed ? 'Retry receiving' : 'Receive file';
    status.textContent = failed ? state.error : manual ? 'Data saver is on. Receive this file when ready.' : state?.state === 'loading' ? 'Receiving automatically…' : 'Waiting to receive automatically…';
    card.setAttribute('aria-busy', String(!failed && !manual));
  }
}
function resetAttachmentLoading() {
  for (const controller of fileTransfers) controller.abort();
  fileTransfers.clear();
  for (const ticket of uploadTickets.values()) { clearTimeout(ticket.timer); ticket.reject(new Error('Connection interrupted. Please retry sending.')); }
  uploadTickets.clear();
  directFileOrigin = null;
  attachmentLoader.reset();
  attachmentObserver?.disconnect();
  for (const request of attachmentRequests.values()) { clearTimeout(request.timer); request.reject(new Error('Connection interrupted.')); }
  attachmentRequests.clear();
}
let directFileOrigin = null;
const uploadTickets = new Map();
const fileTransfers = new Set();
function validateFileUrl(value) {
  const url = new URL(value);
  if (!directFileOrigin || url.origin !== directFileOrigin || url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid file storage address.');
  return url.href;
}
function requestUploadTicket(bytesLength) {
  const requestId = generateSecureToken();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { uploadTickets.delete(requestId); reject(new Error('Upload could not start. Please retry.')); }, 20000);
    uploadTickets.set(requestId, { resolve, reject, timer });
    send({ type: 'prepareUpload', requestId, bytes: bytesLength });
  });
}
async function sendCreate(payload, expectedRoom, options = {}) {
  const currentSocket = socket;
  const valid = () => currentRoomId === expectedRoom && socket === currentSocket && currentSocket?.readyState === WebSocket.OPEN;
  if (!valid()) return false;
  // Older Build 82 servers silently replace unknown durations with two minutes.
  if (!currentSocket.customTimers && payload.expiresInMs != null &&
      ![0, 10000, 30000, 120000, 600000].includes(payload.expiresInMs)) {
    throw new Error("Message not sent. This server needs an update for custom timers. Choose a preset or reconnect.");
  }
  if (!payload.isFile || !directFileOrigin) return send(payload, options.rawBytes);
  let bytes = options.rawBytes || null;
  let ticketPromise = options.ticketPromise || null;
  if (bytes && !ticketPromise) ticketPromise = requestUploadTicket(bytes.length);
  if (!bytes) {
    const parts = payload.text.split(':');
    const approxBytes = Math.floor((parts[0].length * 3) / 4) + Math.floor((parts[1].length * 3) / 4)
      - (parts[0].endsWith('==') ? 2 : parts[0].endsWith('=') ? 1 : 0)
      - (parts[1].endsWith('==') ? 2 : parts[1].endsWith('=') ? 1 : 0);
    if (!ticketPromise) ticketPromise = requestUploadTicket(approxBytes);
    const [iv, cipher] = parts.map(part => atob(part));
    bytes = new Uint8Array(iv.length + cipher.length);
    for (let i = 0; i < iv.length; i++) bytes[i] = iv.charCodeAt(i);
    for (let i = 0; i < cipher.length; i++) bytes[iv.length + i] = cipher.charCodeAt(i);
  }
  const ticket = await ticketPromise;
  if (!valid()) throw new Error('Connection or room changed. Please retry sending.');
  const controller = new AbortController();
  fileTransfers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 110000);
  try {
    const response = await fetch(validateFileUrl(ticket.url), { method: 'PUT', body: bytes,
      headers: { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' },
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal });
    if (!response.ok) throw new Error('File upload failed. Please retry sending.');
    if (!valid()) throw new Error('Connection or room changed. Please retry sending.');
    window.ShareliAttachments.remember(payload);
    currentSocket.send(JSON.stringify({ ...payload, text: '', uploadToken: ticket.token }));
    return true;
  } finally { clearTimeout(timeout); fileTransfers.delete(controller); }
}
async function receiveRemoteAttachment(payload, expectedSocket, room) {
  const key = attachmentKey(room, { id: payload.id, updatedAt: payload.updatedAt });
  const original = messages.find(m => m.id === payload.id && m.updatedAt === payload.updatedAt);
  if (!original || !attachmentRequests.has(key)) return;
  const valid = () => socket === expectedSocket && currentRoomId === room && attachmentRequests.has(key) &&
    messages.includes(original) && original.expiresAt > nowFromServerClock();
  const controller = new AbortController();
  fileTransfers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 55000);
  try {
    if (!Number.isSafeInteger(payload.bytes) || payload.bytes < 28 || payload.bytes > 8 * 1024 * 1024) throw new Error('Invalid file size.');
    const response = await fetch(validateFileUrl(payload.url), { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal });
    if (!response.ok) throw new Error('File could not be received. Please retry.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== payload.bytes) throw new Error('Incomplete file. Please retry.');
    const encrypted = `${await bufferToBase64(bytes.subarray(0, 12))}:${await bufferToBase64(bytes.subarray(12))}`;
    const text = await decryptText(encrypted);
    if (!valid()) return;
    void window.ShareliAttachments.put(room, original, encrypted);
    const message = { ...original, text, deferred: false };
    messages[messages.indexOf(original)] = message;
    renderMessages(); renderPinnedMessage();
    settleAttachmentTransfer({ type: 'attachmentBody', message });
  } catch (error) {
    if (socket === expectedSocket && currentRoomId === room) settleAttachmentTransfer({ type: 'attachmentError', id: payload.id, updatedAt: payload.updatedAt, message: error.message || 'Receiving interrupted. Please retry.' });
  } finally { clearTimeout(timeout); fileTransfers.delete(controller); }
}
function requestAttachment(message, manual = false) {
  const room = currentRoomId;
  const key = attachmentKey(room, message);
  const valid = () => currentRoomId === room && !isSenderBlocked(message.authorId) &&
    (!message.expiresAt || message.expiresAt > nowFromServerClock()) &&
    messages.some(m => m.id === message.id && m.updatedAt === message.updatedAt && m.deferred) &&
    (manual || !dataSaverEnabled());
  attachmentLoader.enqueue(key, { valid, run: async () => {
    const cached = await window.ShareliAttachments.get(room, message);
    if (!valid()) return;
    if (cached) {
      const plainText = await decryptText(cached);
      if (!valid()) return;
      const index = messages.findIndex(m => m.id === message.id && m.updatedAt === message.updatedAt);
      messages[index] = { ...messages[index], text: plainText, deferred: false };
      renderMessages(); renderPinnedMessage();
      return;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { attachmentRequests.delete(key); reject(new Error('Receiving took too long. Please retry.')); }, 60000);
      attachmentRequests.set(key, { id: message.id, version: message.updatedAt, resolve, reject, timer });
      if (socket?.readyState !== WebSocket.OPEN) {
        clearTimeout(timer); attachmentRequests.delete(key); reject(new Error('Reconnect to receive this file.')); return;
      }
      send({ type: 'fetchAttachment', id: message.id, updatedAt: message.updatedAt });
    });
  } }, manual);
}
function settleAttachmentTransfer(payload) {
  const message = payload.message;
  const key = message && typeof message === 'object' ? attachmentKey(currentRoomId, message) :
    [...attachmentRequests.keys()].find(k => attachmentRequests.get(k).id === payload.id &&
      (payload.updatedAt === undefined || attachmentRequests.get(k).version === payload.updatedAt));
  const request = attachmentRequests.get(key);
  if (!request) return;
  clearTimeout(request.timer); attachmentRequests.delete(key);
  if (payload.type === 'attachmentError') request.reject(Object.assign(new Error(payload.message), { retryAfterMs: payload.retryAfterMs }));
  else request.resolve();
}
function observeAttachment(message, card) {
  if (!card || dataSaverEnabled() || document.hidden) return;
  if (!('IntersectionObserver' in window)) { requestAttachment(message); return; }
  if (!attachmentObserver) attachmentObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      attachmentObserver.unobserve(entry.target);
      const pending = observedAttachments.get(entry.target);
      if (!pending || pending.room !== currentRoomId || !entry.target.isConnected || dataSaverEnabled() || document.hidden) continue;
      requestAttachment(pending.message);
    }
  }, { root: boardScrollArea, rootMargin: '400px' });
  observedAttachments.set(card, { room: currentRoomId, message });
  attachmentObserver.observe(card);
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { attachmentLoader.resume(); renderMessages(); }
});
async function encryptAttachmentSummary(text) {
  const summary = window.ShareliAttachments.summary(text);
  if (!summary) return null;
  let encrypted = await encryptText(JSON.stringify(summary));
  if (encrypted.length > 6144) {
    summary.preview = ''; summary.previewTruncated = true;
    encrypted = await encryptText(JSON.stringify(summary));
  }
  return encrypted;
}
function createAttachmentTextPreview(info) {
  if (!info?.preview || !['Code', 'Text'].includes(window.ShareliAttachments.kind(info))) return null;
  const container = document.createElement('section'); container.className = 'attachment-text-preview';
  const header = document.createElement('div'); header.className = 'attachment-preview-heading';
  const label = document.createElement('span');
  label.textContent = `${window.ShareliAttachments.kind(info)} preview · ${info.previewTruncated ? 'partial file' : 'full file'}`;
  const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'file-action-btn';
  copy.textContent = info.previewTruncated ? 'Copy preview' : window.ShareliAttachments.kind(info) === 'Code' ? 'Copy code' : 'Copy text';
  copy.addEventListener('click', () => copyText(info.preview, copy));
  header.append(label, copy);
  const pre = document.createElement('pre'); pre.tabIndex = 0; pre.setAttribute('aria-label', `${info.name} preview`);
  const code = document.createElement('code'); code.textContent = info.preview; pre.append(code);
  container.append(header, pre);
  return container;
}
let typingDrafts = [];
let reconnectTimer = null;
let handshakeTimer = null;
let isConnecting = false;
let typingTimer;
let serverOffset = 0;
let myColor = "#6366f1"; // updated from server hello
const pendingMessages = new Map(); // pendingId → tempMessage, for reliable matching

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearHandshakeTimer() {
  if (handshakeTimer) {
    clearTimeout(handshakeTimer);
    handshakeTimer = null;
  }
}

function hasPendingFileTransfer() {
  if (socket && socket.bufferedAmount > 0) return true;
  for (const msg of pendingMessages.values()) {
    if (msg && msg.isFile) return true;
  }
  return false;
}

function getPendingTimeoutMs(isFile, payloadByteLen = 0) {
  if (!isFile) return 18000;
  // Large files (1MB–5MB) after base64/AES-GCM can take 35s+ end-to-end on cloud proxies / mobile
  return Math.max(60000, Math.min(120000, 35000 + Math.ceil((payloadByteLen || 0) / 80000) * 1000));
}

function isConnectionHealthy(basePongMaxMs = 25000) {
  if (!socket || socket.readyState !== WebSocket.OPEN || !isConnected) return false;
  const effectivePongMaxMs = hasPendingFileTransfer() ? Math.max(basePongMaxMs, 150000) : basePongMaxMs;
  return (Date.now() - lastPongTime) <= effectivePongMaxMs;
}

function registerPendingMessage(tempMessage, timeoutMs = 18000) {
  if (!tempMessage || !tempMessage.id) return;
  if (tempMessage._failTimer) {
    clearTimeout(tempMessage._failTimer);
  }
  tempMessage._socket = socket;
  tempMessage._delivery = new Promise(resolve => { tempMessage._settleDelivery = resolve; });
  pendingMessages.set(tempMessage.id, tempMessage);
  tempMessage._failTimer = setTimeout(() => {
    if (!pendingMessages.has(tempMessage.id)) return;
    pendingMessages.delete(tempMessage.id);
    tempMessage.isFailed = true;
    tempMessage.isPending = false;
    delete tempMessage._failTimer;
    tempMessage._settleDelivery?.(false);
    renderMessages();
  }, timeoutMs);
}

function clearAllPendingMessages() {
  for (const msg of pendingMessages.values()) {
    msg._settleDelivery?.(false);
    if (msg._failTimer) {
      clearTimeout(msg._failTimer);
      delete msg._failTimer;
    }
  }
  pendingMessages.clear();
}

function failPendingMessagesForSocket(deadSocket) {
  if (!deadSocket || pendingMessages.size === 0) return;
  let changed = false;
  for (const [pendingId, msg] of Array.from(pendingMessages.entries())) {
    if (!msg._socket || msg._socket === deadSocket) {
      if (msg._failTimer) {
        clearTimeout(msg._failTimer);
        delete msg._failTimer;
      }
      pendingMessages.delete(pendingId);
      msg._settleDelivery?.(false);
      msg.isFailed = true;
      msg.isPending = false;
      changed = true;
    }
  }
  if (changed) renderMessages();
}
let currentRoomId = getRoomIdFromUrl();
let intentionalDisconnect = false;
let isConnected = false;
let draftSaveTimer;
let toastTimer;
let roomSwitchInProgress = false;
let replyingToMessage = null;
let currentAttachment = null;
let pinnedMessageIds = [];
let currentPinnedIndex = 0;

function syncPinnedPayload(payload) {
  if (Array.isArray(payload.pinnedMessageIds)) {
    pinnedMessageIds = payload.pinnedMessageIds;
  } else if (payload.pinnedMessageId) {
    pinnedMessageIds = [payload.pinnedMessageId];
  } else if (payload.pinnedMessageId === null && !payload.pinnedMessageIds) {
    pinnedMessageIds = [];
  }
  if (currentPinnedIndex >= pinnedMessageIds.length) {
    currentPinnedIndex = Math.max(0, pinnedMessageIds.length - 1);
  }
}
let roomCryptoKey = null;
let cryptoRoomId = null;
let connectGeneration = 0;
let lastConnectedRoomId = null;
let isAwaitingPassword = false;
const activeAudioPlayers = new Map(); // messageId -> { audio, stopUi }

function stopAudioPlayer(messageId = null) {
  if (messageId) {
    const entry = activeAudioPlayers.get(messageId);
    if (entry) {
      try {
        entry.audio.pause();
        entry.audio.src = "";
      } catch {}
      activeAudioPlayers.delete(messageId);
    }
    return;
  }
  for (const [id, entry] of activeAudioPlayers.entries()) {
    try {
      entry.audio.pause();
      entry.audio.src = "";
    } catch {}
    activeAudioPlayers.delete(id);
  }
}

function generateSecureToken() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }
  return "tok-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
}

let renderTimeout;
function debouncedRenderMessages(shouldScroll) {
  clearTimeout(renderTimeout);
  renderTimeout = setTimeout(() => {
    renderMessages();
    renderPinnedMessage();
    if (shouldScroll) {
      requestAnimationFrame(() => scrollToBottom());
    }
  }, 80);
}

// Helpers for scrolling
function scrollToBottom() {
  if (boardScrollArea) {
    requestAnimationFrame(() => {
      boardScrollArea.scrollTo({
        top: boardScrollArea.scrollHeight,
        behavior: 'smooth'
      });
    });
  }
}

// Viewport resize is handled natively by CSS (position: fixed; inset: 0) — no JS listener needed

let currentRoomAuthHash = "";

// Fast one-way SHA-256 hash for zero-knowledge server room authentication
async function computeAuthHash(secret, roomId) {
  if (!secret) return "";
  try {
    const encoder = new TextEncoder();
    const data = encoder.encode(`shareli-auth-v1:${roomId}:${secret}`);
    const hashBuffer = await window.crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    throw new Error("Could not prepare private-room authentication. Please try again.");
  }
}

// Derives a deterministic AES-256 key + hardened server authHash from a single 200k-round PBKDF2 run
async function derivePasswordCredentials(password, roomId) {
  if (!window.crypto || !window.crypto.subtle) {
    throw new Error("WebCrypto API requires HTTPS or localhost.");
  }
  const encoder = new TextEncoder();
  const baseKey = await window.crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derivedBits = await window.crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: encoder.encode("shareli-" + roomId),
      iterations: 200000,
      hash: "SHA-256"
    },
    baseKey,
    512
  );
  const encKeyBytes = derivedBits.slice(0, 32);
  const authKeyBytes = new Uint8Array(derivedBits.slice(32, 64));
  const cryptoKey = await window.crypto.subtle.importKey(
    "raw",
    encKeyBytes,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"]
  );
  const authKeyHex = Array.from(authKeyBytes, b => b.toString(16).padStart(2, "0")).join("");
  const authHash = await computeAuthHash(authKeyHex, roomId);
  return { cryptoKey, authHash };
}

async function setupCryptoKey(expectedRoom = currentRoomId, generation = connectGeneration) {
  const stillCurrent = () => expectedRoom === currentRoomId && generation === connectGeneration;
  roomCryptoKey = null;
  currentRoomAuthHash = '';
  if (!window.crypto?.subtle) {
    if (expectedRoom !== 'public') throw new Error('Private room encryption requires HTTPS or localhost.');
    return;
  }
  let key, authHash = '';
  if (expectedRoom === 'public') {
    const publicKey = 'U2hhcmVUZXh0TGl2ZVB1YmxpY1Jvb21LZXkxMjM0NTY=';
    const raw = new Uint8Array(atob(publicKey).split('').map(c => c.charCodeAt(0)));
    key = await window.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    if (stillCurrent() && window.location.hash) window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } else {
    const params = new URLSearchParams(window.location.hash.slice(1));
    let rawKey = params.get('key');
    if (params.get('pwd') === '1' && !rawKey) {
      const password = await promptForPassword();
      if (!stillCurrent()) return;
      if (!password) { window.location.href = '/'; return; }
      const credentials = await derivePasswordCredentials(password, expectedRoom);
      key = credentials.cryptoKey;
      authHash = credentials.authHash;
    } else {
      if (!rawKey) {
        const generated = await window.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
        const exported = await window.crypto.subtle.exportKey('raw', generated);
        if (!stillCurrent()) return;
        rawKey = btoa(String.fromCharCode(...new Uint8Array(exported)));
        params.set('key', rawKey);
        window.history.replaceState(null, '', '#' + params.toString());
      }
      const raw = new Uint8Array(atob(rawKey).split('').map(c => c.charCodeAt(0)));
      if (raw.byteLength !== 32) throw new Error('Invalid room key. Ask for a complete Shareli link.');
      key = await window.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      authHash = await computeAuthHash(rawKey, expectedRoom);
    }
  }
  // Async crypto from a previous room/connection can never replace the active keys.
  if (stillCurrent()) { roomCryptoKey = key; currentRoomAuthHash = authHash; }
}

// Shows a styled password prompt overlay and resolves with the entered password
// mode: 'join' = entering password to decrypt, 'create' = creating room (handled separately)
function promptForPassword() {
  return new Promise((resolve) => {
    if (!pwModal) { resolve(window.prompt("Enter room password:") || ""); return; }

    isAwaitingPassword = true;

    // SECURITY: Immediately clear any visible messages to prevent data leaks.
    // Without this, previously decrypted messages could flash for ~1 second
    // underneath the password modal when re-entering a password-protected room.
    stopAudioPlayer();
    messages = [];
    typingDrafts = [];
    pinnedMessageIds = [];
    currentPinnedIndex = 0;
    if (messagesEl) messagesEl.innerHTML = "";
    if (typingPreviews) typingPreviews.innerHTML = "";
    renderPinnedMessage();
    if (draftStatus) draftStatus.textContent = "";

    // Switch modal to JOIN mode
    if (pwModalTitle) pwModalTitle.textContent = "🔐 Password Required";
    if (pwModalDesc) pwModalDesc.textContent = "This room is password-protected. Enter the password shared by the room creator to read messages.";
    if (pwModalLabel) pwModalLabel.textContent = "Password";
    if (pwConfirm) pwConfirm.textContent = "Unlock Room";
    if (pwCancel) pwCancel.textContent = "Return to Public";
    pwInput.placeholder = "Enter room password…";
    pwInput.value = "";
    pwInput.type = "password";
    if (pwEyeIcon) pwEyeIcon.innerHTML = `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;

    // Make sure Cancel is visible
    if (pwCancel) pwCancel.style.display = "";

    pwModal.classList.remove("hidden");
    pwModal.setAttribute("aria-hidden", "false");

    const onConfirm = () => {
      const pw = pwInput.value.trim();
      if (!pw && pwConfirm.textContent === "Unlock Room") {
        showToast("Password cannot be empty.");
        pwInput.focus();
        return;
      }
      cleanup();
      resolve(pw);
    };
    
    const onCancel = () => {
      cleanup();
      resolve(null); // return null to indicate cancellation
    };

    const onKeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        onConfirm();
      } else if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };

    const onOverlayClick = (e) => {
      if (e.target === pwModal) onCancel();
    };

    function cleanup() {
      pwInput.value = "";
      isAwaitingPassword = false;
      pwConfirm.removeEventListener("click", onConfirm);
      pwCancel.removeEventListener("click", onCancel);
      if (pwModalX) pwModalX.removeEventListener("click", onCancel);
      pwInput.removeEventListener("keydown", onKeydown);
      document.removeEventListener("keydown", onKeydown);
      pwModal.removeEventListener("click", onOverlayClick);
      pwModal.classList.add("hidden");
      pwModal.setAttribute("aria-hidden", "true");
      // Restore to create-mode defaults
      if (pwModalTitle) pwModalTitle.textContent = "New Private Room";
      if (pwModalDesc) pwModalDesc.textContent = "Optionally add a password. Anyone with the correct password can decrypt messages — the server never sees it.";
      if (pwModalLabel) pwModalLabel.textContent = "Password (optional)";
      if (pwConfirm) pwConfirm.textContent = "Create Room";
      if (pwCancel) pwCancel.textContent = "Cancel";
      pwInput.placeholder = "Leave blank for random key…";
    }

    pwConfirm.addEventListener("click", onConfirm);
    pwCancel.addEventListener("click", onCancel);
    if (pwModalX) pwModalX.addEventListener("click", onCancel);
    pwInput.addEventListener("keydown", onKeydown);
    document.addEventListener("keydown", onKeydown);
    pwModal.addEventListener("click", onOverlayClick);
    setTimeout(() => pwInput.focus(), 50);
  });
}

window.retryPassword = async function() {
  const targetRoom = currentRoomId;
  const generation = connectGeneration;
  const stillCurrent = () => targetRoom === currentRoomId && generation === connectGeneration;
  const newPassword = await promptForPassword();
  if (!stillCurrent()) return;
  if (newPassword) {
    try {
      const creds = await derivePasswordCredentials(newPassword, targetRoom);
      if (!stillCurrent()) return;
      history.replaceState(null, '', '?room=' + encodeURIComponent(targetRoom) + '#pwd=1');
      roomCryptoKey = creds.cryptoKey;
      currentRoomAuthHash = creds.authHash;
    } catch {
      showToast("⚠️ Private room encryption requires HTTPS or localhost.");
      return;
    }
    showToast("Unlocking room...");
    
    stopAudioPlayer();
    messages = [];
    if (messagesEl) messagesEl.innerHTML = "";
    
    disconnect();
    connect({ skipCrypto: true });
  } else {
    // If they cancel, go to public room
    window.location.href = "/";
  }
};

async function encryptText(plainText) {
  if (!plainText) return plainText;
  if (!roomCryptoKey) {
    // Public LAN use can work without WebCrypto; private sends must always fail closed.
    if (currentRoomId === 'public' && !window.crypto?.subtle) return plainText;
    throw new Error('Encryption is not ready. Please reconnect before sending.');
  }
  try {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plainText);
    const ciphertext = await window.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv },
      roomCryptoKey,
      encoded
    );
    const ivBase64 = await bufferToBase64(iv);
    const cipherBase64 = await bufferToBase64(new Uint8Array(ciphertext));
    return `${ivBase64}:${cipherBase64}`;
  } catch (e) {
    console.error("Encryption failed", e);
    throw new Error('Could not encrypt your message. Your draft has been kept.');
  }
}

// Helper to convert Uint8Array to base64 (synchronous fast path for small buffers)
async function bufferToBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  if (bytes.byteLength <= 16384) {
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }
  return new Promise((resolve, reject) => {
    const blob = new Blob([bytes]);
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

function startEarlyUploadTicket(payloadData, expectedRoom) {
  if (!directFileOrigin || !roomCryptoKey || socket?.readyState !== WebSocket.OPEN || expectedRoom !== currentRoomId) return null;
  const predictedBytes = 28 + new TextEncoder().encode(payloadData).byteLength;
  if (predictedBytes > 8 * 1024 * 1024) return null;
  const promise = requestUploadTicket(predictedBytes);
  promise.catch(() => {});
  return promise;
}

async function encryptTextWithBytes(plainText) {
  if (!plainText) return { text: plainText, rawBytes: null };
  if (!roomCryptoKey) {
    if (currentRoomId === 'public' && !window.crypto?.subtle) return { text: plainText, rawBytes: null };
    throw new Error('Encryption is not ready. Please reconnect before sending.');
  }
  try {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const encoded = new TextEncoder().encode(plainText);
    const ciphertext = await window.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv },
      roomCryptoKey,
      encoded
    );
    const cipherBytes = new Uint8Array(ciphertext);
    const rawBytes = new Uint8Array(12 + cipherBytes.length);
    rawBytes.set(iv, 0);
    rawBytes.set(cipherBytes, 12);
    const ivBase64 = await bufferToBase64(iv);
    const cipherBase64 = await bufferToBase64(cipherBytes);
    return { text: `${ivBase64}:${cipherBase64}`, rawBytes };
  } catch (e) {
    console.error("Encryption failed", e);
    throw new Error('Could not encrypt your message. Your draft has been kept.');
  }
}

// Fast synchronous conversion for small payloads; fetch data-URL for large buffers.
async function base64ToBuffer(base64) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(base64).buffer;
  if (base64.length <= 24576) {
    const bin = atob(base64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const res = await fetch(`data:application/octet-stream;base64,${base64}`);
  return await res.arrayBuffer();
}

async function decryptText(encryptedPayload) {
  const decryptionKey = roomCryptoKey;
  if (!encryptedPayload) return encryptedPayload;
  if (!roomCryptoKey) return "🔒 Encrypted Message";
  const invalid = currentRoomId === 'public' ? encryptedPayload : '🔒 Encrypted Message';
  if (typeof encryptedPayload !== 'string' || !encryptedPayload.includes(':')) return invalid;

  try {
    const [ivBase64, cipherBase64] = encryptedPayload.split(':');
    
    // AES-GCM IV is 12 bytes -> exactly 16 chars in base64. Filter out most plaintexts with colons.
    if (ivBase64.length !== 16) {
      return invalid;
    }
    
    const iv = await base64ToBuffer(ivBase64);
    const ciphertext = await base64ToBuffer(cipherBase64);
    
    const decrypted = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv },
      decryptionKey,
      ciphertext
    );
    return new TextDecoder().decode(decrypted);
  } catch (e) {
    console.error("Decryption failed", e);
    // If decryption fails in the public room, it's extremely likely an old plaintext message
    // that happened to have a 16-char string before a colon, or a tampered message.
    return currentRoomId === "public" ? encryptedPayload : "🔒 Encrypted Message";
  }
}

function disconnect(options = {}) {
  resetAttachmentLoading();
  clearReconnectTimer();
  clearHandshakeTimer();
  isConnecting = false;
  stopHeartbeat();
  if (socket) {
    if (options.intentional !== false) {
      intentionalDisconnect = true;
    }
    const s = socket;
    socket = null;
    s.onopen = null;
    s.onmessage = null;
    s.onerror = null;
    s.onclose = null;
    failPendingMessagesForSocket(s);
    try {
      if (s.readyState === WebSocket.OPEN || s.readyState === WebSocket.CONNECTING) {
        s.close(1000, "leaving_room");
      }
    } catch (e) {}
  }
  isConnected = false;
  updateSendState();
}

function forceReconnect(reason = "auto") {
  resetAttachmentLoading();
  clearReconnectTimer();
  clearHandshakeTimer();
  isConnecting = false;
  reconnectAttempts = 0;
  intentionalDisconnect = false;
  stopHeartbeat();

  if (socket) {
    const s = socket;
    socket = null;
    s.onopen = null;
    s.onmessage = null;
    s.onerror = null;
    s.onclose = null;
    failPendingMessagesForSocket(s);
    try {
      if (s.readyState === WebSocket.OPEN) {
        s.close(1000, "force_reconnect");
      } else {
        s.close();
      }
    } catch (e) {}
  }

  isConnected = false;
  updateSendState();
  setConnection("Reconnecting...", "waiting");
  connect();
}

// Local, reversible room-scoped blocks. No block list is sent to the server.
let blockedSenders = [];
try { blockedSenders = JSON.parse(preferences.getItem('shareli_blocks') || '[]'); } catch {}
if (!Array.isArray(blockedSenders)) blockedSenders = [];
blockedSenders = blockedSenders.filter(b => b && typeof b.room === 'string' && typeof b.author === 'string' && b.until > Date.now()).slice(-100);
function isSenderBlocked(author) {
  return blockedSenders.some(b => b.room === currentRoomId && b.author === author && b.until > Date.now());
}
function setSenderBlocked(author, blocked) {
  blockedSenders = blockedSenders.filter(b => b.until > Date.now() && !(b.room === currentRoomId && b.author === author));
  if (blocked) blockedSenders.push({ room: currentRoomId, author, until: Date.now() + 7 * 86400000 });
  blockedSenders = blockedSenders.slice(-100);
  try { preferences.setItem('shareli_blocks', JSON.stringify(blockedSenders)); } catch {}
  messagesEl.querySelectorAll('.message-card').forEach(card => { if (card.dataset.authorId === author) card.remove(); });
  stopAudioPlayer(); renderMessages(); renderTypingDrafts(); renderPinnedMessage();
  showToast(blocked ? 'Sender hidden in this room on this browser for 7 days. You can undo this on their message card.' : 'Sender unblocked.');
}
function reportMessage(message) {
  const room = currentRoomId;
  const dialog = document.createElement('dialog');
  dialog.className = 'report-dialog';
  dialog.setAttribute('aria-labelledby', 'report-title');
  dialog.innerHTML = '<form method="dialog"><h2 id="report-title">Report this message</h2><p>Only room, message and participant identifiers plus your selected reason are sent to the administrator. Message content, files and private keys are not shared. Reports are not monitored continuously.</p><label for="report-reason">Reason</label><select id="report-reason"><option value="spam">Spam</option><option value="harassment">Harassment</option><option value="unsafe">Unsafe content</option><option value="other">Other</option></select><div class="report-dialog-actions"><button value="cancel" class="secondary-action">Cancel</button><button value="submit" class="primary-action">Submit report</button></div></form>';
  const previousFocus = document.activeElement;
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'submit') {
      if (room === currentRoomId && socket?.readyState === WebSocket.OPEN) send({ type: 'report', id: message.id, reason: dialog.querySelector('select').value });
      else showToast('Connection or room changed. Please retry the report.');
    }
    dialog.remove(); previousFocus?.focus();
  }, { once: true });
  document.body.append(dialog); dialog.showModal();
}

// Timings contain durations only, never room IDs, content, URLs or keys.
const connectionTimings = [];
window.getShareliConnectionTimings = () => connectionTimings.map(sample => ({ ...sample }));
let legacySessionBootstrap = false;
async function connect(options = {}) {
  const generation = ++connectGeneration;
  isConnecting = true;
  clearReconnectTimer();
  clearHandshakeTimer();
  const startedAt = performance.now();
  const timing = { cryptoMs: 0, sessionMs: 0, handshakeMs: 0, syncMs: 0, totalMs: 0 };

  const requestedRoom = currentRoomId;
  try {
    if (!options.skipCrypto && (!roomCryptoKey || cryptoRoomId !== requestedRoom)) await setupCryptoKey(requestedRoom, generation);
    if (generation !== connectGeneration || requestedRoom !== currentRoomId) {
      if (generation === connectGeneration) isConnecting = false;
      return;
    }
    cryptoRoomId = requestedRoom;
  } catch (error) {
    if (generation !== connectGeneration || requestedRoom !== currentRoomId) return;
    isConnecting = false;
    setConnection('Encryption unavailable', 'offline');
    showToast(error.message || 'Could not prepare room encryption.');
    return;
  }
  timing.cryptoMs = Math.round(performance.now() - startedAt);
  updateRoomUi();

  if (location.protocol === "file:") {
    isConnecting = false;
    showFileMode();
    return;
  }

  // Ensure any existing socket is cleanly disconnected without setting intentional flag
  if (socket) {
    disconnect({ intentional: false });
  }
  isConnecting = true;
  intentionalDisconnect = false;
  clearReconnectTimer();

  const protocol = location.protocol === "https:" ? "wss" : "ws";
  
  if (!clientTabId) clientTabId = generateSecureToken().slice(0, 16);
  const queryParams = new URLSearchParams();
  let protocols = [];
  if (currentRoomId !== "public") {
    queryParams.set("room", currentRoomId);
    const stored = preferences.getItem(`shareli_admin_token_${currentRoomId}`) || '';
    const adminToken = /^[a-zA-Z0-9_-]{1,128}$/.test(stored) ? stored : '';
    if (!currentRoomAuthHash) {
      isConnecting = false;
      setConnection('Encryption unavailable', 'offline');
      return;
    }
    protocols = ['shareli.v3', `join.${currentRoomAuthHash}.${adminToken}`];
  }
  queryParams.set("tabId", clientTabId);
  queryParams.set("protocol", "3");
  queryParams.set("files", "r2-v1");
  const sessionStartedAt = performance.now();
  if (legacySessionBootstrap || options.forceSession) try {
    const response = await fetch('/api/session', { method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: globalThis.AbortSignal?.timeout?.(20000) });
    if (response.status !== 204) {
      const mismatch = response.status === 404 || response.status === 405 || response.status === 200;
      throw new Error(mismatch ? 'Server update required. Restart the Node server or redeploy the complete app.' : 'Could not establish a secure session. Retrying shortly.');
    }
  } catch (error) {
    if (generation !== connectGeneration || requestedRoom !== currentRoomId) return;
    isConnecting = false;
    setConnection('Connection unavailable', 'offline');
    showToast(error.message || 'Connection unavailable. Retrying...');
    scheduleReconnect();
    return;
  }
  if (generation !== connectGeneration || requestedRoom !== currentRoomId) return;

  timing.sessionMs = Math.round(performance.now() - sessionStartedAt);
  queryParams.set('bootstrap', '1');
  const initialSync = messages.length === 0;
  if (initialSync) queryParams.set('initialSync', '1');

  // Developer admin: handled via shareli_dev_mode cookie (set by /admin/enter)
  // Cookie is HttpOnly so JS can't read it, but browser sends it automatically
  // with WebSocket upgrade request. Server verifies the HMAC-signed cookie.
  // No client-side code needed — admin mode is fully server-verified via cookies.

  const queryString = queryParams.toString() ? `?${queryParams.toString()}` : "";
  const handshakeStartedAt = performance.now();
  let openedAt = 0;
  let historyRequested = false;
  let timingRecorded = false;
  const curSocket = new WebSocket(`${protocol}://${location.host}/ws${queryString}`, protocols);
  curSocket.binaryType = 'arraybuffer';
  socket = curSocket;
  let historyRetryTimer = null;
  function knownMessageVersions() {
    return messages
      .filter(m => !m.id.startsWith('temp-'))
      .map(m => ({ id: m.id, updatedAt: m.updatedAt || m.createdAt, seenCount: Number(m.seenCount) || 1 }));
  }
  function requestHistory() {
    if (socket !== curSocket || requestedRoom !== currentRoomId || curSocket.readyState !== WebSocket.OPEN) return;
    historyRequested = true;
    send({ type: 'sync', known: knownMessageVersions() });
  }
  curSocket.addEventListener('close', () => clearTimeout(historyRetryTimer));

  isConnected = false;
  updateSendState();
  setConnection("Connecting...", "waiting");

  let wakingTimer = setTimeout(() => {
    wakingTimer = null;
    if (socket === curSocket && curSocket.readyState === WebSocket.CONNECTING) {
      setConnection("Waking server...", "waiting");
    }
  }, 2500);
  const clearWakingTimer = () => {
    if (wakingTimer) {
      clearTimeout(wakingTimer);
      wakingTimer = null;
    }
  };
  curSocket.addEventListener('close', clearWakingTimer, { once: true });

  handshakeTimer = setTimeout(() => {
    handshakeTimer = null;
    clearWakingTimer();
    if (socket !== curSocket || curSocket.readyState !== WebSocket.CONNECTING) return;
    console.warn("[Shareli] Connection handshake timed out; retrying...");
    isConnecting = false;
    socket = null;
    failPendingMessagesForSocket(curSocket);
    try { curSocket.close(); } catch (e) {}
    scheduleReconnect();
  }, 25000);

  curSocket.addEventListener("open", () => {
    if (socket !== curSocket) return;
    clearHandshakeTimer();
    clearWakingTimer();
    legacySessionBootstrap = false;
    isConnecting = false;
    openedAt = performance.now();
    timing.handshakeMs = Math.round(openedAt - handshakeStartedAt);
    if (!initialSync) requestHistory(); // Reconnect with known versions.
    // Wait for the authorized room identity before enabling the composer.
    lastPongTime = Date.now();
    updateSendState();
    setConnection("Connected live. Syncing...", "waiting");
    startHeartbeat();
  });

  // Apply state in wire order, even when decryption takes different amounts of time.
  let receiveQueue = Promise.resolve();
  curSocket.addEventListener("message", (event) => {
    if (socket !== curSocket) return;
    lastPongTime = Date.now();
    return receiveQueue = receiveQueue.then(() => applyServerEvent(event)).catch(error => {
      console.error('Could not process room update', error);
      if (socket === curSocket) forceReconnect('invalid_room_update');
    });
  });
  async function applyServerEvent(event) {
    if (socket !== curSocket || requestedRoom !== currentRoomId) return;
    const payload = typeof event.data === 'string' ? JSON.parse(event.data) : await decodeAttachmentWire(event.data);
    if (payload.type === 'uploadTicket') {
      const ticket = uploadTickets.get(payload.requestId);
      if (ticket) {
        clearTimeout(ticket.timer); uploadTickets.delete(payload.requestId);
        if (payload.error) ticket.reject(new Error(payload.error)); else ticket.resolve(payload);
      }
      return;
    }
    if (payload.type === 'attachmentLocation') {
      void receiveRemoteAttachment(payload, curSocket, requestedRoom);
      return;
    }
    if (payload.type === "pong") {
      serverOffset = (payload.serverTime || Date.now()) - Date.now();
      return;
    }
    const isAtBottom = boardScrollArea ? (boardScrollArea.scrollHeight - boardScrollArea.scrollTop - boardScrollArea.clientHeight < 100) : false;

    if (payload.message && typeof payload.message === 'object') {
      const incoming = payload.message;
      if (incoming.attachmentMeta) {
        try { incoming.fileInfo = window.ShareliAttachments.describe(JSON.parse(await decryptText(incoming.attachmentMeta))); } catch {}
      }
      if (payload.type === 'messageAck') {
        const uploaded = window.ShareliAttachments.take(payload.clientMsgId || incoming.clientMsgId);
        if (uploaded) void window.ShareliAttachments.put(requestedRoom, incoming, uploaded);
      } else if (incoming.deferred && (payload.type !== 'newMessage' || dataSaverEnabled())) {
        // New automatic transfers look up the cache in the bounded loader. Avoid
        // blocking the socket queue on a duplicate IndexedDB read.
        const cached = await window.ShareliAttachments.get(requestedRoom, incoming);
        if (cached) { incoming.text = cached; incoming.deferred = false; }
      } else if (incoming.isFile && incoming.text) {
        void window.ShareliAttachments.put(requestedRoom, incoming, incoming.text);
      }
    }
    if (payload.messages) {
      await Promise.all(payload.messages.map(async m => { if (!m.deferred) m.text = await decryptText(m.text); }));
    }
    if (payload.drafts) {
      await Promise.all(payload.drafts.map(async d => { d.text = await decryptText(d.text); }));
    }
    if (payload.message && typeof payload.message === 'object' && payload.type !== 'messageAck' && !payload.message.deferred) {
      payload.message.text = await decryptText(payload.message.text);
    }
    if (socket !== curSocket || requestedRoom !== currentRoomId) return;

    if (payload.type === 'reportResult') { showToast(payload.message); return; }
    if (payload.type === 'syncDeferred') {
      clearTimeout(historyRetryTimer);
      setConnection('Loading chat history…', 'waiting');
      const delay = Math.min(30000, Math.max(250, Number(payload.retryAfterMs) || 10000));
      historyRetryTimer = setTimeout(requestHistory, delay);
      return;
    }
    if (payload.type === 'attachmentError') {
      settleAttachmentTransfer(payload);
      return;
    }
    if (payload.type === 'attachmentBody') {
      const index = messages.findIndex(m => m.id === payload.message.id && m.updatedAt === payload.message.updatedAt);
      if (index >= 0 && (!payload.message.expiresAt || payload.message.expiresAt > nowFromServerClock())) {
        messages[index] = payload.message;
        renderMessages(); renderPinnedMessage();
      }
      settleAttachmentTransfer(payload);
      return;
    }

    if (payload.type === "authRequired") {
      disconnect();
      setConnection("Password required", "offline");
      showToast("🔐 " + (payload.message || "Password required to enter this room."));
      if (messageInput) messageInput.disabled = true;
      if (shareButton) shareButton.disabled = true;
      if (clearRoomButton) clearRoomButton.style.display = "none";
      if (typeof window.retryPassword === "function") {
        window.retryPassword();
      }
      return;
    }

    if (payload.type === "hello") {
      if (payload.roomId !== requestedRoom) {
        disconnect();
        setConnection('Room unavailable', 'offline');
        return;
      }
      isConnected = true;
      reconnectAttempts = 0;
      timing.storeReadMs = payload.storeReadMs ?? null;
      timing.serverJoinMs = payload.serverJoinMs ?? null;
      if (initialSync && payload.initialSync === true) historyRequested = true;
      curSocket.customTimers = payload.customTimers === true;
      directFileOrigin = payload.directFiles?.origin || null;
      historySyncPending = payload.protocolVersion >= 2;
      setConnection(payload.protocolVersion >= 2 ? 'Loading chat history…' : 'Connected live', payload.protocolVersion >= 2 ? 'waiting' : 'online');
      clientId = payload.clientId;
      isAdmin = !!payload.isAdmin;
      const isDevAdmin = !!payload.isDevAdmin;
      if (isDevAdmin) {
        showToast("🛡️ Developer Admin mode active");
      }
      currentRoomId = payload.roomId || currentRoomId;
      updateRoomUi();
      
      if (clearRoomButton) {
        if (currentRoomId === "public") {
          clearRoomButton.style.display = 'none';
        } else if (isAdmin) {
          clearRoomButton.style.display = '';
        } else {
          clearRoomButton.style.display = 'none';
        }
      }

      const savedName = preferences.getItem("shareTextLiveName");
      nameInput.value = savedName || payload.name;
      if (savedName && savedName.trim().slice(0, 28) !== payload.name) send({ type: "setName", name: nameInput.value });
      if (lastConnectedRoomId !== currentRoomId && !messageInput.value && !currentAttachment) restoreDraft();
      lastConnectedRoomId = currentRoomId;
      if (payload.mutedUntil > Date.now()) handleMuted(payload);
      else {
        window._mutedUntil = 0;
        clearInterval(_muteCountdownTimer);
        _muteCountdownTimer = null;
        resetSendButtonState();
      }
      if (payload.protocolVersion >= 2 && !historyRequested) {
        requestHistory();
      }
      
      // Do NOT wipe messages if reconnecting to the same room — keeps chat stable without flashing
      if (roomSwitchInProgress || messages.length === 0) {
        messages = [];
        renderMessages();
      }
      
      typingDrafts = payload.drafts || [];
      syncPinnedPayload(payload);
      serverOffset = (payload.serverTime || Date.now()) - Date.now();
      renderPinnedMessage();
      renderTypingDrafts();
      scrollToBottom();

      if (roomSwitchInProgress) {
        roomSwitchInProgress = false;
        showToast(currentRoomId === "public" ? "You are back in the public room." : "Private room is ready to share.");
      }
    }

    if (payload.type === "history") {
      const idx = messages.findIndex(m => m.id === payload.message.id);
      if (idx !== -1) {
        messages[idx] = payload.message;
      } else {
        // Reconcile temp/failed optimistic message if it actually reached the server right before disconnect
        const tempIdx = payload.message.authorId === clientId && payload.message.clientMsgId
          ? messages.findIndex(m => m.id === payload.message.clientMsgId && m.authorId === clientId)
          : -1;
        if (tempIdx !== -1) {
          const tempMsg = messages[tempIdx];
          if (tempMsg._failTimer) {
            clearTimeout(tempMsg._failTimer);
            delete tempMsg._failTimer;
          }
          pendingMessages.delete(tempMsg.id);
          tempMsg._settleDelivery?.(true);
          messages[tempIdx] = payload.message;
        } else {
          messages.push(payload.message);
        }
      }
      debouncedRenderMessages(isAtBottom);
    }

    if (payload.type === 'syncComplete') {
      if (!timingRecorded) {
        timingRecorded = true;
        timing.syncMs = Math.round(performance.now() - openedAt);
        timing.totalMs = Math.round(performance.now() - startedAt);
        connectionTimings.push(timing);
        if (connectionTimings.length > 20) connectionTimings.shift();
      }
      historySyncPending = false;
      clearTimeout(historyRetryTimer);
      setConnection('Connected live', 'online');
      window.dispatchEvent(new Event('shareli-connected'));
      const activeIds = new Set(payload.ids || []);
      for (const message of messages) {
        if (!activeIds.has(message.id) && !message.id.startsWith('temp-')) stopAudioPlayer(message.id);
      }
      messages = messages.filter(m => activeIds.has(m.id) || m.id.startsWith('temp-'));
      syncPinnedPayload(payload);
      serverOffset = (payload.serverTime || Date.now()) - Date.now();
      renderMessages();
      renderPinnedMessage();
    }

    if (payload.type === "messages") {
      messages = payload.messages || [];
      syncPinnedPayload(payload);
      serverOffset = (payload.serverTime || Date.now()) - Date.now();
      renderMessages();
      renderPinnedMessage();
      if (isAtBottom) scrollToBottom();
    }
    
    if (payload.type === "newMessage" || payload.type === 'messageAck') {
      const requestId = payload.clientMsgId || payload.message.clientMsgId;
      const own = payload.message.authorId === clientId;
      const tmp = own && requestId ? messages.find(m => m.id === requestId && m.authorId === clientId) : null;
      if (payload.type === 'messageAck') {
        if (!tmp) {
          send({ type: 'sync', known: knownMessageVersions() });
          return;
        }
        payload.message.text = tmp.text;
      }
      if (tmp) {
        clearTimeout(tmp._failTimer);
        pendingMessages.delete(requestId);
        tmp._settleDelivery?.(true);
        messages = messages.filter(m => m.id !== tmp.id);
      }
      const existing = messages.findIndex(m => m.id === payload.message.id);
      if (existing >= 0) messages[existing] = payload.message;
      else messages.push(payload.message);
      if (existing < 0) showBrowserNotification(payload.message);
      renderMessages();
      if (isAtBottom) scrollToBottom();
    }

    if (payload.type === "updateMessage") {
      const idx = messages.findIndex(m => m.id === payload.message.id);
      if (idx !== -1) messages[idx] = payload.message;
      renderMessages();
      renderPinnedMessage();
    }

    if (payload.type === "messagesSeen") {
      const updates = Array.isArray(payload.updates) ? payload.updates : [];
      for (const u of updates) {
        const msg = messages.find(m => m.id === u.id);
        if (msg) {
          msg.seenCount = u.seenCount;
        }
        updateMessageSeenCountUi(u.id, u.seenCount);
      }
    }
    
    if (payload.type === "deleteMessage") {
      stopAudioPlayer(payload.messageId);
      messages = messages.filter(m => m.id !== payload.messageId);
      pinnedMessageIds = pinnedMessageIds.filter(id => id !== payload.messageId);
      syncPinnedPayload(payload);
      renderMessages();
      renderPinnedMessage();
    }
    
    if (payload.type === "pinMessage") {
      const prevCount = pinnedMessageIds.length;
      syncPinnedPayload(payload);
      renderMessages();
      renderPinnedMessage();
      if (pinnedMessageIds.length > prevCount) {
        showToast("Note pinned to top.");
      } else if (pinnedMessageIds.length < prevCount) {
        showToast("Note unpinned.");
      }
    }

    if (payload.type === "clearMessages") {
      stopAudioPlayer();
      messages = [];
      pinnedMessageIds = [];
      currentPinnedIndex = 0;
      renderMessages();
      renderPinnedMessage();
    }

    if (payload.type === "presence") {
      // Update our own color from the server's authoritative list
      const me = (payload.users || []).find(u => u.id === clientId);
      if (me) myColor = me.color;
      renderPeople(payload.users || [], payload.count || 0);
    }

    if (payload.type === "typing") {
      typingDrafts = payload.drafts || [];
      renderTypingDrafts();
      if (isAtBottom) scrollToBottom();
    }

    if (payload.type === "broadcast") {
      showBroadcastAnnouncement(payload.message || "");
    }

    if (payload.type === "error") {
      if (typeof payload.message === "string" && payload.message.startsWith("📢 [Admin Announcement]:")) {
        showBroadcastAnnouncement(payload.message.replace(/^📢 \[Admin Announcement\]:\s*/, ""));
      } else {
        showToast(payload.message || "Something went wrong.");
        if (typeof activeBatchRejectionHandler === "function") {
          activeBatchRejectionHandler(payload.message || "Upload rejected.");
        }
        let targetPending = null;
        if (payload.clientMsgId && pendingMessages.has(payload.clientMsgId)) {
          targetPending = pendingMessages.get(payload.clientMsgId);
        }
        if (targetPending) {
          if (targetPending._failTimer) {
            clearTimeout(targetPending._failTimer);
            delete targetPending._failTimer;
          }
          targetPending._settleDelivery?.(false);
          targetPending.isFailed = true;
          targetPending.isPending = false;
          pendingMessages.delete(targetPending.id);
          renderMessages();
        }
      }
    }

    if (payload.type === "muted") {
      handleMuted(payload);
    }

    if (payload.type === "systemNotice") {
      showSystemNotice(payload.message);
    }
  }

  curSocket.addEventListener("close", () => {
    if (socket !== curSocket) return;
    clearHandshakeTimer();
    isConnecting = false;
    resetAttachmentLoading();
    stopHeartbeat();
    failPendingMessagesForSocket(curSocket);
    // A cached new client can encounter an older backend during a rolling deploy.
    // Attempt the previous secure session endpoint once with jitter to avoid a thundering herd.
    if (!openedAt && !legacySessionBootstrap && !options.forceSession && !intentionalDisconnect) {
      legacySessionBootstrap = true;
      clearReconnectTimer();
      const jitter = 200 + Math.floor(Math.random() * 700);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connect({ forceSession: true });
      }, jitter);
      return;
    }
    scheduleReconnect();
  });

  curSocket.addEventListener("error", () => {
    if (socket !== curSocket) return;
    stopHeartbeat();
  });
}

let heartbeatTimer = null;
let lastPongTime = Date.now();

function startHeartbeat() {
  stopHeartbeat();
  lastPongTime = Date.now();
  heartbeatTimer = setInterval(() => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      stopHeartbeat();
      return;
    }

    // If no pong or server message received for > 75s (150s during active large file transfer), connection is a zombie
    const timeSincePong = Date.now() - lastPongTime;
    if (!isConnectionHealthy(75000)) {
      console.warn("[Shareli] Heartbeat timeout: no response in", Math.round(timeSincePong / 1000), "s. Forcing reconnect.");
      stopHeartbeat();
      forceReconnect("heartbeat_timeout");
      return;
    }

    // Avoid queuing redundant pings behind an actively draining large file frame
    if (socket.bufferedAmount > 0) return;

    try {
      send({ type: "ping" });
    } catch (err) {
      console.warn("[Shareli] Ping send failed:", err);
      forceReconnect("ping_error");
    }
  }, 12000);
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

let reconnectAttempts = 0;
function scheduleReconnect() {
  if (intentionalDisconnect) {
    intentionalDisconnect = false;
    reconnectAttempts = 0;
    return;
  }

  isConnecting = false;
  isConnected = false;
  updateSendState();
  clearReconnectTimer();

  // If the browser knows the device is offline, update UI and poll gently
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    setConnection("Offline (No Internet)", "offline");
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (typeof navigator !== "undefined" && navigator.onLine) {
        forceReconnect("online_poll");
      } else {
        scheduleReconnect();
      }
    }, 3000);
    return;
  }

  setConnection("Reconnecting...", "waiting");
  reconnectAttempts += 1;
  // Jitter prevents all clients reconnecting together during a server restart.
  const delay = Math.min(1200 * Math.pow(1.6, reconnectAttempts - 1), 30000) * (0.8 + Math.random() * 0.4);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

function getRoomIdFromUrl() {
  if (location.protocol === "file:") return "public";
  const params = new URLSearchParams(location.search);
  return normalizeRoomId(params.get("room"));
}

function normalizeRoomId(value) {
  const roomId = String(value || "public").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 48);
  return roomId || "public";
}

function getRoomUrl(roomId = currentRoomId) {
  if (location.protocol === "file:") return "http://127.0.0.1:3000";

  // Invitations must never include imported share text or campaign parameters.
  const url = new URL('/', location.href);
  if (roomId !== 'public') {
    url.searchParams.set('room', roomId);
    if (roomId === currentRoomId) {
      const hash = new URLSearchParams(location.hash.slice(1));
      if (hash.get('key')) url.hash = new URLSearchParams({ key: hash.get('key') }).toString();
      else if (hash.get('pwd') === '1') url.hash = 'pwd=1';
    }
  }
  return url.toString();
}

function updateRoomUi() {
  const preview = document.getElementById('live-preview-toggle');
  if (preview) preview.checked = preferences.getItem(`shareli-live-preview-${currentRoomId === 'public' ? 'public' : 'private'}`) === 'true';
  const publicRoom = currentRoomId === 'public';
  document.getElementById('room-security-label').textContent = publicRoom ? 'Public room' : 'End-to-end encrypted';
  document.getElementById('room-access-label').textContent = publicRoom ? 'Open to everyone' : 'Keep the room link private';
  document.querySelector('.trust-bar').setAttribute('aria-label', publicRoom ? 'Public room: accessible to everyone' : 'Private room: end-to-end encrypted; keep the room link private');
  roomLink.value = getRoomUrl();
  roomLabel.textContent = currentRoomId === "public"
    ? "Public room: everyone joins this room automatically."
    : `Private room: ${currentRoomId}`;
  document.getElementById("room-chip").textContent = currentRoomId === "public" ? "Public" : "Private";
  if (mobileRoomName) mobileRoomName.textContent = currentRoomId === "public" ? "Public Room" : "Private Room";
  defaultRoomButton.disabled = currentRoomId === "public";
}

function randomIndex(max) {
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    const arr = new Uint32Array(1);
    window.crypto.getRandomValues(arr);
    return arr[0] % max;
  }
  return Math.floor(Math.random() * max);
}

function generateRoomId() {
  const words = ["quick", "bright", "quiet", "fresh", "open", "clear", "live", "shared"];
  const second = ["note", "room", "text", "link", "page", "space", "group", "flow"];
  const pick = (items) => items[randomIndex(items.length)];
  const suffixChars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let suffix = "";
  for (let i = 0; i < 6; i++) {
    suffix += suffixChars[randomIndex(suffixChars.length)];
  }
  return `${pick(words)}-${pick(second)}-${suffix}`;
}

function switchRoom(roomId, options = {}) {
  if (location.protocol === "file:") return;

  const shouldPushState = options.pushState !== false;

  clearReconnectTimer();
  clearTimeout(typingTimer);
  clearTimeout(draftSaveTimer);
  saveDraft();
  stopAudioPlayer();
  currentRoomId = normalizeRoomId(roomId);
  roomSwitchInProgress = true;
  if (shouldPushState) {
    history.pushState({}, "", getRoomUrl(currentRoomId));
  }

  messages = [];
  typingDrafts = [];
  clearAllPendingMessages();
  lastTypingSentText = "";
  clientId = "";
  pinnedMessageIds = [];
  currentPinnedIndex = 0;
  reportedSeenIds.clear();
  pendingSeenBatch.clear();
  setReplyingTo(null);
  clearAttachment();
  messageInput.value = "";
  messageInput.style.height = "auto";
  charCount.textContent = "0/50000";
  renderMessages();
  renderPinnedMessage();
  renderTypingDrafts();
  renderPeople([], 0);
  updateOwnLivePreview();
  updateRoomUi();

  disconnect();
  connect();
}

function setConnection(label, state) {
  if (connectionLabel) connectionLabel.textContent = label;
  statusDot.classList.toggle("online", state === "online");
  statusDot.classList.toggle("offline", state === "offline");
  statusDot.classList.toggle("syncing", state === "waiting");
}

function showToast(message, duration = 2800) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, duration);
}

function isUserMuted() {
  return Boolean(window._mutedUntil && Date.now() < window._mutedUntil);
}

function resetSendButtonState() {
  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    shareButton.innerHTML = `<span style="font-size:11px;font-weight:700;letter-spacing:-0.5px;">${remaining}s</span>`;
    shareButton.disabled = true;
  } else {
    shareButton.innerHTML = DEFAULT_SEND_ICON;
    updateSendState();
  }
}

function updateSendState() {
  // If user is currently muted, keep controls disabled
  if (isUserMuted()) {
    shareButton.disabled = true;
    messageInput.disabled = true;
    return;
  }

  // Restore default paper plane icon if mute has ended or residual text is stuck
  if (!shareButton.querySelector("svg") && shareButton.innerHTML !== SPINNER_SVG) {
    shareButton.innerHTML = DEFAULT_SEND_ICON;
  }

  // When recording voice note, the send button is active so the user can send it with 1 click!
  if (voiceRecMode === "recording") {
    shareButton.disabled = !isConnected;
    messageInput.disabled = true;
    return;
  }

  messageInput.disabled = false;
  if (attachButton) attachButton.disabled = false;
  if (attachPhotoBtn) attachPhotoBtn.disabled = false;
  const voiceBtn = document.getElementById("voice-note-btn");
  if (voiceBtn) voiceBtn.disabled = false;
  const hasText = /\S/.test(messageInput.value);
  shareButton.disabled = !isConnected || (!hasText && !currentAttachment);
}

// Anti-Spam: Handle server mute notification with countdown
let _muteCountdownTimer = null;
function handleMuted(payload) {
  const mutedUntil = payload.mutedUntil || (Date.now() + 60000);
  window._mutedUntil = mutedUntil;
  failPendingMessagesForSocket(socket);

  // Disable controls immediately
  shareButton.disabled = true;
  messageInput.disabled = true;
  if (attachButton) attachButton.disabled = true;
  if (attachPhotoBtn) attachPhotoBtn.disabled = true;
  const voiceBtn = document.getElementById("voice-note-btn");
  if (voiceBtn) voiceBtn.disabled = true;

  // Clear any pending attachment
  if (currentAttachment) {
    currentAttachment = null;
    resetAttachmentPreviewDom();
  }

  // Show initial toast
  showToast(`⛔ ${payload.message || 'You have been muted for spamming.'}`);

  // Clear any previous countdown
  if (_muteCountdownTimer) {
    clearInterval(_muteCountdownTimer);
    _muteCountdownTimer = null;
  }

  const tick = () => {
    const remaining = Math.ceil((mutedUntil - Date.now()) / 1000);
    if (remaining <= 0) {
      // Mute expired — re-enable everything cleanly
      clearInterval(_muteCountdownTimer);
      _muteCountdownTimer = null;
      window._mutedUntil = 0;
      resetSendButtonState();
      showToast("✅ You can send messages again.");
    } else {
      shareButton.innerHTML = `<span style="font-size:11px;font-weight:700;letter-spacing:-0.5px;">${remaining}s</span>`;
      shareButton.disabled = true;
    }
  };

  tick();
  _muteCountdownTimer = setInterval(tick, 1000);
}

// Anti-Spam: Show a system notice in the chat (visible to all users)
function showSystemNotice(message) {
  if (!messagesEl || !message) return;

  const notice = document.createElement("div");
  notice.className = "system-notice";
  notice.style.cssText = "text-align: center; padding: 8px 0; width: 100%;";

  const pill = document.createElement("span");
  pill.style.cssText = "display: inline-flex; align-items: center; gap: 6px; padding: 6px 16px; background: var(--surface-soft); border: 1px solid var(--line); border-radius: 20px; font-size: 0.8rem; color: var(--muted); font-weight: 500;";
  pill.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
  pill.appendChild(document.createTextNode(String(message)));

  notice.appendChild(pill);
  messagesEl.appendChild(notice);
  scrollToBottom();
}

// Floating Glassmorphic Broadcast Announcement System (18s timer + Hover-to-Pause)
let _broadcastInterval = null;
let _broadcastRemainingMs = 18000;
let _broadcastTotalMs = 18000;
let _isBroadcastHovered = false;

function playAnnouncementChime() {
  if (typeof window.AudioContext !== "undefined" || typeof window.webkitAudioContext !== "undefined") {
    try {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioContext();
      
      // Dual-tone celebratory announcement chime (chord)
      const playTone = (freq, delay, duration) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, ctx.currentTime + delay);
        gain.gain.setValueAtTime(0, ctx.currentTime + delay);
        gain.gain.linearRampToValueAtTime(0.3, ctx.currentTime + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + delay + duration);
        osc.start(ctx.currentTime + delay);
        osc.stop(ctx.currentTime + delay + duration + 0.05);
      };

      playTone(523.25, 0.0, 0.35);  // C5
      playTone(659.25, 0.09, 0.38); // E5
      playTone(783.99, 0.18, 0.55); // G5
    } catch (e) {
      // Audio fallback
    }
  }
}

function showBroadcastAnnouncement(message) {
  if (!message || typeof message !== "string") return;

  const popup = document.getElementById("broadcast-popup");
  const bodyEl = document.getElementById("broadcast-popup-body");
  const timerSecEl = document.getElementById("broadcast-timer-sec");
  const progressBar = document.getElementById("broadcast-progress-bar");

  // 1. Play announcement chime
  playAnnouncementChime();

  // 2. Add system notice to chat history as well, so it remains visible permanently
  showSystemNotice(`📢 Official Announcement: ${message}`);

  if (!popup || !bodyEl) {
    showToast(`📢 ${message}`);
    return;
  }

  // 3. Populate popup text
  bodyEl.textContent = message;

  // 4. Reveal popup
  popup.classList.remove("hidden");

  // 5. Setup countdown timer (18 seconds default) with Hover-to-Pause
  _broadcastTotalMs = 18000;
  _broadcastRemainingMs = _broadcastTotalMs;
  _isBroadcastHovered = false;

  const hint = popup.querySelector(".broadcast-hint");
  if (hint) {
    hint.innerHTML = 'Auto-dismisses in <strong id="broadcast-timer-sec">18</strong>s (hover to pause)';
  }

  if (progressBar) progressBar.style.width = "100%";

  clearInterval(_broadcastInterval);
  _broadcastInterval = setInterval(() => {
    if (_isBroadcastHovered) return;

    _broadcastRemainingMs -= 100;
    const secEl = document.getElementById("broadcast-timer-sec");
    if (secEl) {
      secEl.textContent = Math.ceil(Math.max(0, _broadcastRemainingMs) / 1000);
    }
    if (progressBar) {
      const pct = Math.max(0, (_broadcastRemainingMs / _broadcastTotalMs) * 100);
      progressBar.style.width = `${pct}%`;
    }

    if (_broadcastRemainingMs <= 0) {
      hideBroadcastAnnouncement();
    }
  }, 100);
}

function hideBroadcastAnnouncement() {
  clearInterval(_broadcastInterval);
  const popup = document.getElementById("broadcast-popup");
  if (popup) {
    popup.classList.add("hidden");
  }
}

// Initialize announcement event listeners
(function initBroadcastPopup() {
  const popup = document.getElementById("broadcast-popup");
  const closeBtn = document.getElementById("close-broadcast-btn");
  const dismissBtn = document.getElementById("dismiss-broadcast-btn");

  if (popup) {
    popup.addEventListener("mouseenter", () => {
      _isBroadcastHovered = true;
      const hint = popup.querySelector(".broadcast-hint");
      if (hint) hint.innerHTML = "⏸ <strong>Paused</strong> (reading mode)";
    });

    popup.addEventListener("mouseleave", () => {
      _isBroadcastHovered = false;
      const hint = popup.querySelector(".broadcast-hint");
      if (hint) hint.innerHTML = 'Auto-dismisses in <strong id="broadcast-timer-sec">' + Math.ceil(Math.max(0, _broadcastRemainingMs) / 1000) + '</strong>s (hover to pause)';
    });

    // Touch support for mobile devices
    popup.addEventListener("touchstart", () => {
      _isBroadcastHovered = true;
      const hint = popup.querySelector(".broadcast-hint");
      if (hint) hint.innerHTML = "⏸ <strong>Paused</strong> (tap 'Got it' to close)";
    }, { passive: true });
  }

  if (closeBtn) {
    closeBtn.addEventListener("click", hideBroadcastAnnouncement);
  }
  if (dismissBtn) {
    dismissBtn.addEventListener("click", hideBroadcastAnnouncement);
  }
})();

function getDraftKey() {
  return `share-text-live:draft:${currentRoomId}`;
}

function saveDraft() {
  const value = messageInput.value;
  try {
    if (currentRoomId !== 'public' || !value.trim()) {
      preferences.removeItem(getDraftKey());
      if (draftStatus && draftStatus.textContent) draftStatus.textContent = "Draft ready";
    } else {
      // Limit saved draft to 15,000 characters to prevent mobile LocalStorage quota crashes
      const toSave = value.length > 15000 ? value.slice(0, 15000) : value;
      const persisted = preferences.setItem(getDraftKey(), toSave);
      if (draftStatus && draftStatus.textContent) draftStatus.textContent = persisted ? "Draft saved" : "Draft in this tab";
    }
  } catch (err) {
    // Silently ignore quota exceeded errors on mobile
  }
}

function saveDraftSoon() {
  clearTimeout(draftSaveTimer);
  draftStatus.textContent = "Saving draft...";
  draftSaveTimer = setTimeout(saveDraft, 250);
}

function restoreDraft() {
  const savedDraft = currentRoomId === 'public' ? preferences.getItem(getDraftKey()) || '' : '';
  if (currentRoomId !== 'public') preferences.removeItem(getDraftKey());
  messageInput.value = savedDraft;
  if (savedDraft.length > 250) {
    messageInput.style.height = "120px";
    messageInput.style.overflowY = "auto";
  } else {
    messageInput.style.height = "auto";
    const targetHeight = Math.min(messageInput.scrollHeight, 120);
    messageInput.style.height = (targetHeight > 0 ? targetHeight : 40) + "px";
    messageInput.style.overflowY = messageInput.scrollHeight > 120 ? "auto" : "hidden";
  }
  charCount.textContent = `${savedDraft.length}/50000`;
  draftStatus.textContent = savedDraft ? "Draft restored" : "Draft ready";
  updateOwnLivePreview();
  updateSendState();
}

function setControlsEnabled(enabled) {
  for (const control of [nameInput, saveNameButton, messageInput, expirySelect, shareButton]) {
    control.disabled = !enabled;
  }
}

function showFileMode() {
  launchNotice.hidden = false;
  setConnection("Server needed", "offline");
  setControlsEnabled(false);
  peopleCount.textContent = "0 people";
  peopleList.innerHTML = "";
  renderMessages();
}

function encodeAttachmentWire(payload, rawBytes) {
  if (payload.type !== 'create' || !payload.isFile) return null;
  // A fresh upload already has the encrypted IV + ciphertext. Only retries
  // restored from the text cache need to decode base64 again.
  if (!rawBytes) {
    if (!/^[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+={0,2}$/.test(payload.text || '')) return null;
    const [iv, cipher] = payload.text.split(':').map(part => atob(part));
    rawBytes = new Uint8Array(iv.length + cipher.length);
    for (let i = 0; i < iv.length; i++) rawBytes[i] = iv.charCodeAt(i);
    for (let i = 0; i < cipher.length; i++) rawBytes[iv.length + i] = cipher.charCodeAt(i);
  }
  const metadata = { ...payload }; delete metadata.text;
  const header = new TextEncoder().encode(JSON.stringify(metadata));
  if (header.length > 8192) return null;
  const bytes = new Uint8Array(8 + header.length + rawBytes.length);
  bytes.set([83, 76, 66, 49]); new DataView(bytes.buffer).setUint32(4, header.length);
  bytes.set(header, 8);
  bytes.set(rawBytes, 8 + header.length);
  return bytes;
}
async function decodeAttachmentWire(data) {
  const bytes = new Uint8Array(data);
  if (bytes.length < 8 || bytes[0] !== 83 || bytes[1] !== 76 || bytes[2] !== 66 || bytes[3] !== 49) throw new Error('Invalid attachment frame');
  const length = new DataView(bytes.buffer).getUint32(4);
  const start = 8 + length;
  if (length > 8192 || bytes.length < start + 28) throw new Error('Invalid attachment header');
  const payload = JSON.parse(new TextDecoder().decode(bytes.subarray(8, start)));
  if (payload.type !== 'attachmentBody' || !payload.message) throw new Error('Unexpected binary message');
  payload.message.text = `${await bufferToBase64(bytes.subarray(start, start + 12))}:${await bufferToBase64(bytes.subarray(start + 12))}`;
  return payload;
}

function send(payload, rawBytes) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  if (payload.type === 'create') window.ShareliAttachments.remember(payload);
  socket.send(encodeAttachmentWire(payload, rawBytes) || JSON.stringify(payload));
  return true;
}

async function waitForConnection(timeoutMs = 8000) {
  if (isConnectionHealthy(25000)) {
    return true;
  }

  // Socket is closed, disconnected, or has timed out on heartbeat (zombie)
  forceReconnect("waitForConnection");

  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (isConnectionHealthy(25000)) {
      return true;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  return !!(socket && socket.readyState === WebSocket.OPEN && isConnected);
}

async function copyText(value, button) {
  const text = String(value || "").trim();
  if (!text) return;

  const originalHtml = button ? button.innerHTML : null;
  const isIconBtn = button && (button.classList.contains("icon-action-btn") || !!button.querySelector("svg"));

  const applySuccessFeedback = () => {
    if (!button) return;
    if (isIconBtn) {
      button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
      button.title = "Copied!";
    } else {
      button.textContent = "Copied";
    }
  };

  try {
    await navigator.clipboard.writeText(text);
    applySuccessFeedback();
  } catch {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.append(textarea);
    textarea.select();
    document.execCommand("copy");
    textarea.remove();
    applySuccessFeedback();
  }

  showToast("Copied to clipboard.");

  if (button) {
    setTimeout(() => {
      if (isIconBtn && originalHtml) {
        button.innerHTML = originalHtml;
        button.title = button.getAttribute("aria-label") || "Copy";
      } else {
        button.textContent = button.dataset.defaultLabel || "Copy";
      }
    }, 1400);
  }
}

function formatTime(value) {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit"
  }).format(new Date(value));
}

function getMessageSnippet(msg, maxLen = 80) {
  if (!msg) return "";
  if (isSenderBlocked(msg.authorId)) return "Hidden sender";
  if (msg.deferred) return "Attachment — load to preview";
  let raw = msg.text || "";
  if (raw.startsWith('{"__v":1')) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed.file) {
        const f = parsed.file;
        const fname = f.name ? ` "${f.name}"` : "";
        if (f.type && f.type.startsWith("image/")) {
          return `📷 Photo${fname}`;
        } else if (f.type && f.type.startsWith("audio/")) {
          return `🎤 Voice note${fname}`;
        } else if (f.type && f.type.startsWith("video/")) {
          return `🎥 Video${fname}`;
        } else {
          return `📎 File${fname}`;
        }
      }
      if (typeof parsed.text === "string") {
        raw = parsed.text;
      }
    } catch (e) {}
  }
  if (raw === "🔒 Encrypted Message") {
    return "🔒 Encrypted note";
  }
  const clean = raw.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return "Note";
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen).trim() + "…";
}

function dataURItoBlob(dataURI) {
  try {
    const parts = dataURI.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';
    const byteString = atob(parts[1]);
    const ab = new ArrayBuffer(byteString.length);
    const ia = new Uint8Array(ab);
    for (let i = 0; i < byteString.length; i++) {
      ia[i] = byteString.charCodeAt(i);
    }
    return new Blob([ia], { type: mime });
  } catch (e) {
    return null;
  }
}

async function copyImageToClipboard(dataUrl, button = null) {
  if (!dataUrl) return false;

  if (button && button.dataset.isCopying === "true") return false;
  if (button) button.dataset.isCopying = "true";

  const originalHtml = button ? button.innerHTML : null;
  const isIconBtn = button && (button.classList.contains("icon-action-btn") || button.classList.contains("icon-button") || button.classList.contains("image-overlay-btn") || !!button.querySelector("svg"));

  const applySuccessFeedback = () => {
    if (!button) return;
    if (button.classList.contains("image-overlay-btn")) {
      button.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg> Copied!';
    } else if (isIconBtn) {
      button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
      button.title = "Copied!";
    } else {
      button.textContent = "Copied!";
    }
  };

  const restoreButton = () => {
    if (button) {
      setTimeout(() => {
        if (originalHtml) {
          button.innerHTML = originalHtml;
          button.title = button.getAttribute("aria-label") || button.dataset.defaultLabel || "Copy image";
        }
        delete button.dataset.isCopying;
      }, 1400);
    }
  };

  try {
    if (!navigator.clipboard || !window.ClipboardItem) {
      throw new Error("Async Clipboard API is not supported in this environment");
    }

    // Fast synchronous extraction if Data URL
    let blob = null;
    if (dataUrl.startsWith("data:")) {
      blob = dataURItoBlob(dataUrl);
    }
    if (!blob) {
      const res = await fetch(dataUrl);
      blob = await res.blob();
    }

    // Standardize to image/png for ClipboardItem compatibility across Chromium & Safari
    if (blob.type !== 'image/png') {
      blob = await new Promise((resolve, reject) => {
        const img = new Image();
        if (!dataUrl.startsWith("data:")) {
          img.crossOrigin = "anonymous";
        }
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth || img.width;
          canvas.height = img.naturalHeight || img.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0);
          canvas.toBlob((pngBlob) => {
            if (pngBlob) resolve(pngBlob);
            else reject(new Error("Canvas export to PNG failed"));
          }, "image/png");
        };
        img.onerror = () => reject(new Error("Failed to load image for clipboard write"));
        img.src = dataUrl;
      });
    }

    await navigator.clipboard.write([
      new ClipboardItem({ 'image/png': blob })
    ]);
    applySuccessFeedback();
    showToast("Image copied to clipboard!");
    restoreButton();
    return true;
  } catch (err) {
    console.error("Failed to copy image to clipboard:", err);
    if (button) delete button.dataset.isCopying;
    showToast("Could not copy image directly. Try Download instead.");
    return false;
  }
}

async function triggerAttachmentDownload(attachmentData) {
  if (!attachmentData || !attachmentData.data) return;
  const fileName = attachmentData.name || (attachmentData.type && attachmentData.type.startsWith("image/") ? "image.png" : "download");
  const approxBytes = attachmentData.size || Math.round((attachmentData.data.length || 0) * 0.75);

  uploadProgress.show(fileName, approxBytes, "Preparing download...", "⬇️");
  uploadProgress.update(30, "Processing file...");

  try {
    let blob = null;
    if (attachmentData.data.startsWith("data:")) {
      blob = dataURItoBlob(attachmentData.data);
    }
    if (!blob) {
      const res = await fetch(attachmentData.data);
      blob = await res.blob();
    }
    uploadProgress.update(75, "Saving to your device...");

    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    uploadProgress.complete("Downloaded!");
    showToast(`✅ "${fileName}" downloaded!`);
  } catch (e) {
    uploadProgress.hide();
    console.error("Download failed", e);
    showToast("Download failed");
  }
}

let isShareInProgress = false;

async function shareFileAttachment(attachmentData, button = null) {
  if (!attachmentData || !attachmentData.data) return false;

  // Prevent duplicate concurrent share dialogs (avoids InvalidStateError)
  if (isShareInProgress) return false;
  isShareInProgress = true;

  if (button) {
    button.style.pointerEvents = "none";
  }

  try {
    let blob = null;
    if (attachmentData.data.startsWith("data:")) {
      blob = dataURItoBlob(attachmentData.data);
    } else {
      const res = await fetch(attachmentData.data);
      blob = await res.blob();
    }
    const mimeType = attachmentData.type || (blob ? blob.type : "application/octet-stream");
    const isImage = !!(mimeType && mimeType.startsWith("image/"));
    const fileName = attachmentData.name || (isImage ? "image.png" : "file");
    const file = new File([blob], fileName, { type: mimeType });

    // Clean promotional branding
    const promoText = "Shared via Shareli • https://shareli.online";

    // 1. Direct Native System Share with the actual file & branding!
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: fileName,
          text: promoText
        });
        return true;
      } catch (shareErr) {
        if (shareErr.name === "AbortError" || shareErr.name === "InvalidStateError") {
          return false; // User closed share menu or an earlier share is still active
        }
        // Retry without text in case the target app only accepts pure files
        try {
          await navigator.share({
            files: [file],
            title: fileName
          });
          return true;
        } catch (retryErr) {
          if (retryErr.name === "AbortError" || retryErr.name === "InvalidStateError") {
            return false;
          }
          throw retryErr;
        }
      }
    }

    // 2. Direct binary file sharing is not supported on this browser/OS:
    // Download the file automatically and notify the user with a clear, professional toast
    await triggerAttachmentDownload(attachmentData);
    showToast("Direct sharing is not supported on this browser. File downloaded — you can now attach and send it directly!", 4500);
    return true;
  } catch (err) {
    if (err.name === "AbortError" || err.name === "InvalidStateError") {
      return false; // Silent ignore when user dismisses or earlier share is resolving
    }
    console.warn("System share error:", err);
    await triggerAttachmentDownload(attachmentData);
    showToast("Direct sharing failed on this device. File downloaded to your device so you can share it manually.", 4500);
    return false;
  } finally {
    // Brief cooldown delay to allow OS share sheet to fully settle
    setTimeout(() => {
      isShareInProgress = false;
      if (button) {
        button.style.pointerEvents = "";
      }
    }, 350);
  }
}

async function copyFileAttachment(attachmentData, button = null) {
  if (!attachmentData || !attachmentData.data) return false;

  if (button && button.dataset.isCopying === "true") return false;
  if (button) button.dataset.isCopying = "true";

  const originalHtml = button ? button.innerHTML : null;
  const originalTitle = button ? (button.getAttribute("title") || "") : "";

  const applySuccessFeedback = (label = "Copied Link!", msg = "Link copied!") => {
    if (!button) return;
    if (button.classList.contains("file-action-btn")) {
      button.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg> ${label}`;
    } else if (button.classList.contains("icon-button") || button.querySelector("svg")) {
      button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    } else {
      button.textContent = label;
    }
    showToast(msg);
  };

  const restoreButton = () => {
    if (button) {
      setTimeout(() => {
        if (originalHtml) button.innerHTML = originalHtml;
        if (originalTitle) button.title = originalTitle;
        delete button.dataset.isCopying;
      }, 1800);
    }
  };

  try {
    const isTextFile = (attachmentData.type && (attachmentData.type.startsWith("text/") || attachmentData.type === "application/json" || attachmentData.type === "application/javascript")) ||
      (attachmentData.name && /\.(txt|md|json|js|ts|html|css|py|java|c|cpp|sh|csv|xml|yaml|yml|sql|env)$/i.test(attachmentData.name));

    // 1. Text/code files: copy actual text contents
    if (isTextFile) {
      let textContent = "";
      if (attachmentData.data.startsWith("data:")) {
        const parts = attachmentData.data.split(",");
        if (parts.length > 1) {
          try {
            textContent = decodeURIComponent(escape(atob(parts[1])));
          } catch (e) {
            textContent = atob(parts[1]);
          }
        }
      } else {
        const res = await fetch(attachmentData.data);
        textContent = await res.text();
      }

      if (textContent && navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(textContent);
        applySuccessFeedback("Copied Content!", "File content copied to clipboard!");
        restoreButton();
        return true;
      }
    }

    // 2. Binary files (PDF, DOCX, ZIP, etc.):
    let blob = null;
    if (attachmentData.data.startsWith("data:")) {
      blob = dataURItoBlob(attachmentData.data);
    } else {
      const res = await fetch(attachmentData.data);
      blob = await res.blob();
    }

    const mimeType = attachmentData.type || (blob ? blob.type : "application/octet-stream");
    const fileName = attachmentData.name || "file";

    // Attempt to write file to clipboard if browser supports it
    if (navigator.clipboard && window.ClipboardItem) {
      try {
        const fileObj = new File([blob], fileName, { type: mimeType });
        const item = new ClipboardItem({ [mimeType]: fileObj });
        await navigator.clipboard.write([item]);
        applySuccessFeedback("Copied File!", `"${fileName}" copied to clipboard!`);
        restoreButton();
        return true;
      } catch (clipErr) {
        // Expected in browsers without binary file clipboard support
      }
    }

    // Copying a file must not silently put an entire private room key on the clipboard.
    if (currentRoomId !== 'public' && !window.confirm('This browser cannot copy the file directly. Copy an invitation to the entire private room instead?')) {
      restoreButton();
      return false;
    }
    const roomUrl = typeof getRoomUrl === "function" ? getRoomUrl() : window.location.href;
    const shareText = `📎 ${fileName}\n🔒 Open & Download securely on Shareli:\n${roomUrl}`;

    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(shareText);
      applySuccessFeedback("Copied Link!", `Secure link for "${fileName}" copied! Paste into WhatsApp or Telegram.`);
      restoreButton();
      return true;
    }

    throw new Error("Clipboard API not available");
  } catch (err) {
    console.error("Failed to copy file info:", err);
    if (button) delete button.dataset.isCopying;
    showToast("Could not copy file directly.");
    return false;
  }
}

function getFileEmoji(fileName = "", mimeType = "") {
  const ext = (fileName.split('.').pop() || "").toLowerCase();
  if (mimeType && mimeType.startsWith("image/")) return "🖼️";
  if (mimeType && mimeType.startsWith("audio/")) return "🎵";
  if (mimeType && mimeType.startsWith("video/")) return "🎬";
  if (ext === "pdf") return "📕";
  if (["zip", "rar", "7z", "tar", "gz"].includes(ext)) return "📦";
  if (["doc", "docx", "odt", "rtf"].includes(ext)) return "📝";
  if (["xls", "xlsx", "csv", "tsv"].includes(ext)) return "📊";
  if (["ppt", "pptx", "key"].includes(ext)) return "📽️";
  if (["js", "ts", "py", "html", "css", "json", "c", "cpp", "java", "rs", "go", "php", "sh", "sql"].includes(ext)) return "💻";
  return "📄";
}

function formatMessageForCopy(message) {
  if (!message) return "";
  let text = String(message.text || "");
  if (text.startsWith('{"__v":1')) {
    try {
      const parsed = JSON.parse(text);
      return parsed.text || "";
    } catch (e) {}
  }
  return text;
}

function formatRemaining(ms) {
  if (ms <= 0) return "Disappearing now";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}s left`;

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const nextSeconds = seconds % 60;
    return nextSeconds ? `${minutes}m ${nextSeconds}s left` : `${minutes}m left`;
  }
  
  const hours = Math.floor(minutes / 60);
  const nextMinutes = minutes % 60;
  return nextMinutes ? `${hours}h ${nextMinutes}m left` : `${hours}h left`;
}

function nowFromServerClock() {
  return Date.now() + serverOffset;
}

function updateCountdowns() {
  const now = nowFromServerClock();

  for (const card of messagesEl.querySelectorAll(".message-card")) {
    const expiresAtStr = card.dataset.expiresAt;
    // Fast-path: skip non-expiring messages — "Keep", "Sending...", "Failed"
    // labels are set once during renderMessages() and never change per-second.
    // This eliminates querySelector + style writes for the majority of cards.
    if (!expiresAtStr) continue;
    const expiresAt = Number(expiresAtStr);
    if (!expiresAt) continue;

    const createdAt = Number(card.dataset.createdAt || 0);
    const label = card.querySelector(".expires-label");
    const bar = card.querySelector(".expiry-bar span");

    const remaining = Math.max(0, expiresAt - now);
    const total = Math.max(1, expiresAt - createdAt);
    if (label) label.textContent = formatRemaining(remaining);
    if (bar) bar.style.width = `${Math.max(0, Math.round((remaining / total) * 100))}%`;

    // Client-side auto-cleanup: When countdown reaches 0, show 'Disappearing now' for ~1.2s, then cleanly remove.
    // This ensures messages never get stuck on screen if network packets drop or server broadcast is delayed.
    if (remaining <= 0) {
      const expiredFor = now - expiresAt;
      if (expiredFor >= 1200 && !card.classList.contains("disappearing")) {
        card.classList.add("disappearing");
        setTimeout(() => {
          const msgId = card.dataset.messageId;
          if (msgId) stopAudioPlayer(msgId);
          card.remove();
          if (msgId) {
            messages = messages.filter(m => m.id !== msgId);
            if (pinnedMessageIds.includes(msgId)) {
              pinnedMessageIds = pinnedMessageIds.filter(id => id !== msgId);
              renderPinnedMessage();
            }
            if (messageCount) {
              messageCount.textContent = `${messages.length} ${messages.length === 1 ? "note" : "notes"}`;
            }
          }
          if (messages.length === 0) {
            renderMessages();
          }
        }, 350);
      }
    }
  }
}

async function retryPendingMessage(messageId) {
  const retryRoom = currentRoomId;
  const msg = messages.find(m => m.id === messageId);
  if (!msg || msg.isRetrying) return;
  msg.isRetrying = true;

  try {
    msg.isFailed = false;
    msg.isPending = true;
    renderMessages();

    const connected = await waitForConnection(6000);
    if (!connected || retryRoom !== currentRoomId || !messages.includes(msg)) {
      msg.isFailed = true;
      msg.isPending = false;
      renderMessages();
      showToast("⚠️ Could not connect to send note.");
      return;
    }

    msg.authorId = clientId || msg.authorId;
    msg.authorColor = myColor;
    const encryptedText = await encryptText(msg.text);
    const payload = {
      type: "create",
      text: encryptedText,
      attachmentMeta: msg.isFile ? await encryptAttachmentSummary(msg.text) : null,
      isFile: Boolean(msg.isFile),
      clientMsgId: messageId,
      expiresInMs: typeof msg.expiresInMs === "number" ? msg.expiresInMs : Number(expirySelect ? expirySelect.value : 0)
    };
    if (msg.replyTo) {
      payload.replyTo = msg.replyTo;
    }

    if (retryRoom !== currentRoomId || !messages.includes(msg) || !await sendCreate(payload, retryRoom)) {
      msg.isFailed = true;
      msg.isPending = false;
      renderMessages();
      showToast("⚠️ Could not deliver note.");
      return;
    }

    registerPendingMessage(msg, getPendingTimeoutMs(Boolean(msg.isFile), encryptedText.length));
  } catch (error) {
    msg.isFailed = true;
    msg.isPending = false;
    showToast(error.message || 'Could not retry message.');
    renderMessages();
  } finally {
    delete msg.isRetrying;
  }
}

// ═══════════════════════════════════════════════════════════════
//  DELIVERY & SEEN RECEIPTS (TOTAL VIEWER COUNT)
// ═══════════════════════════════════════════════════════════════
const reportedSeenIds = new Set();
let pendingSeenBatch = new Set();
let seenBatchTimer = null;

function flushSeenBatch() {
  if (seenBatchTimer) {
    clearTimeout(seenBatchTimer);
    seenBatchTimer = null;
  }
  if (pendingSeenBatch.size === 0 || !isConnected) return;
  const idsToSend = Array.from(pendingSeenBatch);
  pendingSeenBatch.clear();
  send({ type: "seen", ids: idsToSend });
}

function queueMessageSeen(messageId) {
  if (!messageId || reportedSeenIds.has(messageId)) return;
  reportedSeenIds.add(messageId);
  pendingSeenBatch.add(messageId);
  if (!seenBatchTimer) {
    seenBatchTimer = setTimeout(flushSeenBatch, 300);
  }
}

function updateMessageSeenCountUi(messageId, count) {
  const card = messagesEl ? messagesEl.querySelector(`.message-card[data-message-id="${messageId}"]`) : null;
  if (!card) return;
  const badge = card.querySelector(".message-seen-badge");
  const countEl = card.querySelector(".seen-count");
  const num = Number(count) || 1;
  if (countEl) countEl.textContent = num;
  if (badge) {
    const isMultiple = num > 1;
    badge.classList.toggle("is-seen-multiple", isMultiple);
    badge.title = isMultiple ? `Viewed by ${num} people` : `Viewed by 1 person`;
    badge.setAttribute("aria-label", `Viewed by ${num} people`);
  }
}

let messageSeenObserver = null;
if (typeof IntersectionObserver !== "undefined") {
  messageSeenObserver = new IntersectionObserver((entries) => {
    if (document.hidden) return;
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const id = entry.target.dataset.messageId;
        const authorId = entry.target.dataset.authorId;
        if (id && authorId !== clientId) {
          queueMessageSeen(id);
          messageSeenObserver.unobserve(entry.target);
        }
      }
    }
  }, { threshold: 0.15 });
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && isConnected) {
    const cards = messagesEl ? messagesEl.querySelectorAll(".message-card") : [];
    for (const card of cards) {
      const id = card.dataset.messageId;
      const authorId = card.dataset.authorId;
      if (id && authorId !== clientId && !reportedSeenIds.has(id)) {
        const rect = card.getBoundingClientRect();
        if (rect.top < window.innerHeight && rect.bottom > 0) {
          queueMessageSeen(id);
        }
      }
    }
    flushSeenBatch();
  }
});

// ═══════════════════════════════════════════════════════════════
//  WEB SHARE TARGET API (PWA NATIVE SHARING)
// ═══════════════════════════════════════════════════════════════
function getAndClearSharedPayload() {
  return new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    try {
      const req = indexedDB.open('shareli_share_target', 1);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('shared_data')) {
          db.createObjectStore('shared_data', { keyPath: 'id' });
        }
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        const tx = db.transaction('shared_data', 'readwrite');
        const store = tx.objectStore('shared_data');
        const getReq = store.get('latest_share');
        getReq.onsuccess = () => {
          const data = getReq.result;
          if (data) {
            store.delete('latest_share');
          }
          resolve(data && Date.now() - data.timestamp < 300000 ? data : null);
        };
        getReq.onerror = () => resolve(null);
        tx.oncomplete = () => db.close();
      };
      req.onerror = () => resolve(null);
    } catch (e) {
      resolve(null);
    }
  });
}

function stageSharedFiles(files) {
  document.getElementById('shared-files-review')?.remove();
  const panel = document.createElement('div');
  panel.id = 'shared-files-review';
  panel.className = 'shared-files-review';
  const summary = document.createElement('p');
  summary.textContent = `${files.length} files ready. Choose your room, then send.`;
  const sendButton = document.createElement('button');
  sendButton.type = 'button'; sendButton.className = 'secondary-action'; sendButton.textContent = 'Send these files';
  const cancel = document.createElement('button');
  cancel.type = 'button'; cancel.className = 'secondary-action'; cancel.textContent = 'Discard import';
  sendButton.addEventListener('click', async () => {
    if (currentRoomId === 'public' && !window.confirm('Send these files to the public room, where everyone can download them?')) return;
    panel.remove(); await sendMultipleFiles(files);
  });
  cancel.addEventListener('click', () => panel.remove());
  panel.append(summary, sendButton, cancel);
  messageForm.before(panel);
}

async function checkWebShareTarget() {
  const params = new URLSearchParams(window.location.search);
  const isSharedTarget = params.get('shared_target') || params.get('shared');
  const paramText = params.get('text') || params.get('shared_text');
  const paramUrl = params.get('url') || params.get('shared_url');
  const paramTitle = params.get('title') || params.get('shared_title');

  let importedText = [paramTitle, paramText, paramUrl].filter(Boolean).join('\n').trim();

  try {
    const sharedData = isSharedTarget ? await getAndClearSharedPayload() : null;
    if (sharedData) {
      if (Array.isArray(sharedData.files) && sharedData.files.length > 0) {
        if (sharedData.files.length === 1) {
          await processFile(sharedData.files[0]);
        } else {
          stageSharedFiles(sharedData.files);
        }
        showToast(`📎 Shared ${sharedData.files.length} file(s) imported!`);
      }

      const textParts = [sharedData.title, sharedData.text, sharedData.url].filter(Boolean).join('\n').trim();
      if (textParts) {
        importedText = importedText ? `${importedText}\n${textParts}` : textParts;
      }
    }
  } catch (err) {
    console.warn("Share target processing error:", err);
  }

  if (importedText) {
    if (messageInput) {
      messageInput.value = messageInput.value ? `${messageInput.value}\n${importedText}` : importedText;
      updateSendState();
      messageInput.focus();
    }
    showToast("📥 Shared content imported!");
  }

  if (isSharedTarget || paramText || paramUrl || paramTitle) {
    const cleanUrl = new URL(window.location.href);
    ['shared_target', 'shared', 'text', 'url', 'title', 'shared_text', 'shared_url', 'shared_title'].forEach(p => cleanUrl.searchParams.delete(p));
    window.history.replaceState(null, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash);
  }
}

function renderMessages() {
  attachmentObserver?.disconnect();
  const now = nowFromServerClock();
  messages = messages.filter(m => !m.expiresAt || m.expiresAt > now);
  if (messageCount) messageCount.textContent = `${messages.length} ${messages.length === 1 ? "note" : "notes"}`;
  if (copyAllButton) copyAllButton.disabled = messages.length === 0;
  if (clearRoomButton) clearRoomButton.disabled = messages.length === 0;
  if (exportRoomButton) exportRoomButton.disabled = messages.length === 0;
  if (exportRoomMdButton) exportRoomMdButton.disabled = messages.length === 0;

  if (messages.length === 0) {
    codeSnippetStore.clear();
    reportedSeenIds.clear();
    stopAudioPlayer();
    messagesEl.innerHTML = "";
    const empty = document.createElement("div");
    empty.id = "empty-state";
    empty.style.cssText = "text-align: center; margin: auto; padding: 40px 20px; color: var(--muted); display: flex; flex-direction: column; align-items: center; justify-content: center; height: 100%;";
    const emptyNoticeHtml = currentRoomId === "public"
      ? `<div style="background: rgba(99, 102, 241, 0.1); color: var(--accent-strong); border: 1px solid rgba(99, 102, 241, 0.25); padding: 8px 12px; border-radius: 8px; font-size: 0.85rem; display: flex; align-items: center; gap: 8px; margin-bottom: 24px; max-width: 420px; text-align: left;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>
        <span><b>Public room</b> · Anyone can see what you send. Use a private room for personal messages.</span>
      </div>`
      : `<div style="background: rgba(30, 169, 108, 0.1); color: var(--private-text); border: 1px solid rgba(30, 169, 108, 0.2); padding: 8px 12px; border-radius: 8px; font-size: 0.85rem; display: flex; align-items: center; gap: 8px; margin-bottom: 24px; max-width: 400px; text-align: left;">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0;"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
        <span>Messages and files are <b>end-to-end encrypted</b>. Only share the invitation with people you trust.</span>
      </div>`;
    empty.innerHTML = `
      ${emptyNoticeHtml}
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="margin-bottom: 16px; opacity: 0.5;"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
      <h3 style="margin: 0 0 8px; color: var(--text);">${historySyncPending ? 'Loading chat history…' : 'Ready to share'}</h3>
      <p style="margin: 0; font-size: 0.9rem;">${historySyncPending ? 'Your messages will appear automatically. No refresh needed.' : 'Drag and drop a file anywhere, or paste text to begin.'}</p>
    `;

    if (currentRoomId === "public") {
      empty.innerHTML += `
        <button id="empty-state-private-btn" class="secondary-action" style="margin-top: 24px; display: inline-flex; align-items: center; gap: 8px; font-weight: 500;">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>
          Create Private Room
        </button>
      `;
    }

    messagesEl.append(empty);

    const privateBtn = document.getElementById("empty-state-private-btn");
    if (privateBtn) {
      privateBtn.addEventListener("click", () => {
        const newRoomBtn = document.getElementById("new-room");
        if (newRoomBtn) newRoomBtn.click();
      });
    }

    return;
  }

  // Remove empty state if present
  const emptyState = document.getElementById("empty-state");
  if (emptyState) emptyState.remove();

  // Smart diffing: remove any DOM cards that are no longer in the messages array
  // Build a Map of existing cardId → element for O(1) lookups (eliminates O(n²) querySelector per message)
  const messageIdSet = new Set(messages.map(m => m.id));
  const existingCards = messagesEl.querySelectorAll(".message-card");
  const cardMap = new Map();
  for (const card of existingCards) {
    const cardId = card.dataset.messageId;
    if (cardId && !messageIdSet.has(cardId)) {
      stopAudioPlayer(cardId);
      card.remove();
    } else if (cardId) {
      cardMap.set(cardId, card);
    }
  }

  // Pre-build message lookup map for O(1) reply-to resolution (eliminates O(n) find per reply)
  const messageMap = new Map(messages.map(m => [m.id, m]));

  for (const message of messages) {
    const isPinned = pinnedMessageIds.includes(message.id);
    const existingNode = cardMap.get(message.id) || null;
    if (existingNode) {
      existingNode.classList.toggle("is-pinned", isPinned);
      const pinnedBadge = existingNode.querySelector(".message-pinned-badge");
      if (pinnedBadge) {
        pinnedBadge.classList.toggle("hidden", !isPinned);
      }
      const existingPinBtn = existingNode.querySelector(".pin-message");
      if (existingPinBtn) {
        existingPinBtn.textContent = isPinned ? "Unpin" : "Pin";
        existingPinBtn.title = isPinned ? "Unpin this note" : "Pin note to top";
        existingPinBtn.setAttribute("aria-label", isPinned ? "Unpin this note" : "Pin note to top");
      }

      const seenBadge = existingNode.querySelector(".message-seen-badge");
      const seenCountEl = existingNode.querySelector(".seen-count");
      const count = Number(message.seenCount) || 1;
      if (seenCountEl) seenCountEl.textContent = count;
      if (seenBadge) {
        const isMultiple = count > 1;
        seenBadge.classList.toggle("is-seen-multiple", isMultiple);
        seenBadge.title = isMultiple ? `Viewed by ${count} people` : `Viewed by 1 person`;
        seenBadge.setAttribute("aria-label", `Viewed by ${count} people`);
      }
      if (message.authorId !== clientId && message.id && !reportedSeenIds.has(message.id)) {
        if (messageSeenObserver) {
          messageSeenObserver.observe(existingNode);
        } else {
          queueMessageSeen(message.id);
        }
      }

      const msgUpdatedAt = String(message.updatedAt || message.createdAt || "");
      if (existingNode.dataset.updatedAt === msgUpdatedAt && existingNode.dataset.deferred === String(!!message.deferred) && existingNode.dataset.blocked === String(isSenderBlocked(message.authorId))) {
        if (message.deferred && !isSenderBlocked(message.authorId)) observeAttachment(message, existingNode.querySelector('.attachment-preview'));
        existingNode.classList.toggle("is-pending", !!message.isPending);
        existingNode.classList.toggle("is-failed", !!message.isFailed);

        if (message.isPending) {
          existingNode.style.opacity = "0.55";
          existingNode.style.pointerEvents = "none";
          existingNode.title = "Sending…";
          const pendLabel = existingNode.querySelector(".expires-label");
          if (pendLabel) pendLabel.textContent = "Sending...";
          const pendBar = existingNode.querySelector(".expiry-bar span");
          if (pendBar) pendBar.style.width = "100%";
        } else {
          existingNode.style.pointerEvents = "";
        }

        if (message.isFailed) {
          existingNode.style.opacity = "0.85";
          existingNode.style.outline = "1.5px solid #ef4444";
          existingNode.style.borderRadius = "10px";
          existingNode.title = "Failed to send";
          const failLabel = existingNode.querySelector(".expires-label");
          if (failLabel) failLabel.textContent = "Failed";
          const failBar = existingNode.querySelector(".expiry-bar span");
          if (failBar) failBar.style.width = "0%";
          if (!existingNode.querySelector(".fail-badge")) {
            const failBadge = document.createElement("div");
            failBadge.className = "fail-badge";
            failBadge.style.cssText = "font-size:0.75rem;color:#ef4444;margin-top:6px;display:flex;align-items:center;gap:6px;cursor:pointer;";
            failBadge.innerHTML = `⚠️ Not delivered. <span style="text-decoration:underline;font-weight:600;">Tap to retry</span>`;
            failBadge.addEventListener("click", () => retryPendingMessage(message.id));
            existingNode.querySelector(".message-text")?.after(failBadge);
          }
        } else if (!message.isPending) {
          existingNode.style.opacity = "";
          existingNode.style.outline = "";
          existingNode.title = "";
          existingNode.querySelector(".fail-badge")?.remove();
        }

        continue;
      }
    }

    const node = template.content.firstElementChild.cloneNode(true);
    const avatar = node.querySelector(".avatar");
    const author = node.querySelector(".author");
    const timestamp = node.querySelector(".timestamp");
    const text = node.querySelector(".message-text");
    const expiresLabel = node.querySelector(".expires-label");
    const editForm = node.querySelector(".edit-form");
    const editInput = editForm.querySelector("textarea");
    const copyButton = node.querySelector(".copy-message");
    const copyImageBtn = node.querySelector(".copy-image-action");
    const shareAttachmentBtn = node.querySelector(".share-attachment-action");
    const quickCopyBtn = node.querySelector(".quick-copy-btn");
    const quickShareBtn = node.querySelector(".quick-share-btn");
    const quickDownloadBtn = node.querySelector(".quick-download-btn");
    const editButton = node.querySelector(".edit-message");
    const cancelButton = node.querySelector(".cancel-edit");
    const deleteButton = node.querySelector(".delete-message");
    const replyButton = node.querySelector(".reply-message");
    const pinButton = node.querySelector(".pin-message");
    const menuBtn = node.querySelector(".msg-menu-btn");
    const dropdown = node.querySelector(".msg-dropdown");
    
    const replyContext = node.querySelector(".message-reply-context");
    const replyContextAuthor = node.querySelector(".reply-context-author");
    const replyContextText = node.querySelector(".reply-context-text");

    const mColor = message.authorColor || "#6366f1";
    avatar.style.background = /^#(?:[0-9a-fA-F]{3}){1,2}$|^hsl\(\s*\d+(?:deg)?[\s,]+\d+%[\s,]+\d+%\s*\)$/.test(mColor) ? mColor : "#6366f1";
    node.dataset.createdAt = message.createdAt;
    node.dataset.messageId = message.id;
    node.dataset.authorId = message.authorId || "";
    node.dataset.expiresAt = message.expiresAt || "";
    node.dataset.updatedAt = message.updatedAt || message.createdAt || "";
    node.dataset.deferred = String(!!message.deferred);
    node.dataset.blocked = String(isSenderBlocked(message.authorId));

    const seenBadge = node.querySelector(".message-seen-badge");
    const seenCountEl = node.querySelector(".seen-count");
    const count = Number(message.seenCount) || 1;
    if (seenCountEl) seenCountEl.textContent = count;
    if (seenBadge) {
      const isMultiple = count > 1;
      seenBadge.classList.toggle("is-seen-multiple", isMultiple);
      seenBadge.title = isMultiple ? `Viewed by ${count} people` : `Viewed by 1 person`;
      seenBadge.setAttribute("aria-label", `Viewed by ${count} people`);
    }
    
    node.classList.toggle("is-pinned", isPinned);
    const pinnedBadge = node.querySelector(".message-pinned-badge");
    if (pinnedBadge) {
      pinnedBadge.classList.toggle("hidden", !isPinned);
    }
    if (pinButton) {
      pinButton.textContent = isPinned ? "Unpin" : "Pin";
      pinButton.title = isPinned ? "Unpin this note" : "Pin note to top";
      pinButton.setAttribute("aria-label", isPinned ? "Unpin this note" : "Pin note to top");
    }

    if (isSenderBlocked(message.authorId)) {
      node.replaceChildren();
      const label = document.createElement('p'); label.textContent = 'Messages from this sender are hidden on this browser.';
      const undo = document.createElement('button'); undo.className = 'secondary-action'; undo.textContent = 'Unblock sender';
      undo.addEventListener('click', () => setSenderBlocked(message.authorId, false));
      node.append(label, undo);
      if (existingNode) existingNode.replaceWith(node); else messagesEl.append(node);
      continue;
    }
    if (dropdown && message.authorId !== clientId && !message.id.startsWith('temp-')) {
      const block = document.createElement('button'); block.type = 'button'; block.textContent = 'Hide sender';
      block.addEventListener('click', () => setSenderBlocked(message.authorId, true));
      const report = document.createElement('button'); report.type = 'button'; report.textContent = 'Report message';
      report.addEventListener('click', () => { dropdown.classList.add('hidden'); reportMessage(message); });
      dropdown.append(block, report);
    }

    const isOwnMessage = message.authorId === clientId;
    
    if (isOwnMessage) {
      node.classList.add("is-own");
    } else if (message.id && !reportedSeenIds.has(message.id)) {
      if (messageSeenObserver) {
        messageSeenObserver.observe(node);
      } else {
        queueMessageSeen(message.id);
      }
    }
    
    if (!isOwnMessage) {
      if (editButton) editButton.style.display = "none";
      if (!isAdmin) {
        if (deleteButton) deleteButton.style.display = "none";
      } else {
        if (deleteButton) {
          deleteButton.textContent = "🗑 Delete (Admin)";
          deleteButton.title = "Delete this message as room admin";
          deleteButton.style.background = "var(--red)";
          deleteButton.style.borderColor = "var(--red)";
          deleteButton.style.color = "white";
        }
      }
    } else {
      // 15-minute edit window
      const EDIT_WINDOW_MS = 15 * 60 * 1000;
      const messageAge = Date.now() + serverOffset - message.createdAt;
      if (messageAge > EDIT_WINDOW_MS) {
        if (editButton) {
          editButton.disabled = true;
          editButton.style.opacity = "0.4";
          editButton.style.cursor = "not-allowed";
          editButton.textContent = "Edit (expired)";
          editButton.title = "Editing is only available within 15 minutes of sending";
        }
      }
    }
    
    if (message.isPending) {
      node.classList.add("is-pending");
      node.style.opacity = "0.55";
      node.style.pointerEvents = "none";
      node.title = "Sending…";
      if (expiresLabel) expiresLabel.textContent = "Sending...";
      const pendingBar = node.querySelector(".expiry-bar span");
      if (pendingBar) pendingBar.style.width = "100%";
    }
    if (message.isFailed) {
      node.classList.add("is-failed");
      node.style.opacity = "0.85";
      node.style.outline = "1.5px solid #ef4444";
      node.style.borderRadius = "10px";
      node.title = "Failed to send";
      if (expiresLabel) expiresLabel.textContent = "Failed";
      const failBar = node.querySelector(".expiry-bar span");
      if (failBar) failBar.style.width = "0%";
      const failBadge = document.createElement("div");
      failBadge.className = "fail-badge";
      failBadge.style.cssText = "font-size:0.75rem;color:#ef4444;margin-top:6px;display:flex;align-items:center;gap:6px;cursor:pointer;";
      failBadge.innerHTML = `⚠️ Not delivered. <span style="text-decoration:underline;font-weight:600;">Tap to retry</span>`;
      failBadge.addEventListener("click", () => retryPendingMessage(message.id));
      node.querySelector(".message-text")?.after(failBadge);
    }
    author.textContent = message.authorName || "Guest";
    if (message.isDevAdmin) {
      // Highlight admin name
      author.style.cssText = "color:#818cf8;font-weight:700;";
      // Styled verified badge (can't be faked by copying — server-verified only)
      const devBadge = document.createElement("span");
      devBadge.className = "dev-admin-badge";
      devBadge.innerHTML = "✓ DEV";
      devBadge.title = "Verified Developer — Server verified identity";
      author.appendChild(devBadge);
    }
    
    if (message.replyTo) {
      const parentMsg = messageMap.get(message.replyTo);
      if (parentMsg) {
        replyContext.classList.remove('hidden');
        replyContextAuthor.textContent = parentMsg.authorName || "Guest";
        replyContextText.textContent = getMessageSnippet(parentMsg, 90);
        
        replyContext.addEventListener('click', () => {
          const targetCard = document.querySelector(`.message-card[data-message-id="${parentMsg.id}"]`);
          if (targetCard) {
            targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
            targetCard.classList.remove('pulse-highlight');
            void targetCard.offsetWidth;
            targetCard.classList.add('pulse-highlight');
            setTimeout(() => {
              targetCard.classList.remove('pulse-highlight');
            }, 2000);
          }
        });
      }
    }

    timestamp.textContent = message.updatedAt !== message.createdAt
      ? `Edited by ${message.editorName || 'someone'} at ${formatTime(message.updatedAt)}`
      : formatTime(message.createdAt);
      
    let messageContent = message.text || "";
    let attachmentData = null;
    
    if (messageContent.startsWith('{"__v":1')) {
      try {
        const parsed = JSON.parse(messageContent);
        if (typeof parsed.text === 'string') messageContent = parsed.text;
        if (parsed.file) {
          const data = parsed.file.data;
          if (typeof data === 'string' && /^data:[^,]{0,256};base64,/i.test(data)) {
            attachmentData = { ...window.ShareliAttachments.describe(parsed.file), data };
          } else messageContent = 'Attachment unavailable. Ask the sender to resend the file.';
        }
      } catch (e) {}
    }
    
    // Hide text for voice notes (the player is the content)
    if (attachmentData && attachmentData.type && attachmentData.type.startsWith("audio/")) {
      text.innerHTML = '';
    } else if (messageContent === "🔒 Encrypted Message" && currentRoomId !== "public") {
      if (editButton) editButton.style.display = "none";
      if (deleteButton) deleteButton.style.display = "none";
      if (menuBtn) menuBtn.style.display = "none";
      if (quickCopyBtn) quickCopyBtn.classList.add("hidden");
      if (quickShareBtn) quickShareBtn.classList.add("hidden");
      if (quickDownloadBtn) quickDownloadBtn.classList.add("hidden");
      if (replyButton) replyButton.style.display = "none";
      if (pinButton) pinButton.style.display = "none";

      text.innerHTML = `
        <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding: 14px 16px; background: var(--surface-soft); border: 1px solid rgba(239, 68, 68, 0.2); border-radius: 12px; margin-top: 6px;">
          
          <div style="display: flex; align-items: center; justify-content: center; width: 40px; height: 40px; border-radius: 10px; background: rgba(239, 68, 68, 0.1); color: var(--danger); flex-shrink: 0;">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
              <path d="M7 11V7a5 5 0 0 1 10 0v4"></path>
            </svg>
          </div>
          
          <div style="flex: 1; min-width: 180px;">
            <div style="font-weight: 600; font-size: 0.95rem; color: var(--ink); margin-bottom: 2px;">Decryption Failed</div>
            <div style="font-size: 0.85rem; color: var(--muted); line-height: 1.4;">Incorrect password or corrupted data.</div>
          </div>

          <button class="secondary-action retry-password-btn" style="flex-shrink: 0; font-size: 0.85rem; font-weight: 600; min-height: 36px; padding: 0 16px; border-radius: 8px; background: var(--canvas); color: var(--danger); border: 1px solid rgba(239, 68, 68, 0.3);">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin-right: 6px;">
              <path d="M21 2v6h-6"></path>
              <path d="M3 12a9 9 0 0 1 15-6.7L21 8"></path>
              <path d="M3 22v-6h6"></path>
              <path d="M21 12a9 9 0 0 1-15 6.7L3 16"></path>
            </svg>
            Retry
          </button>
          
        </div>
      `;
      const retryBtn = text.querySelector('.retry-password-btn');
      if (retryBtn) {
        retryBtn.addEventListener('click', () => {
          if (typeof window.retryPassword === 'function') window.retryPassword();
        });
      }
    } else {
      text.innerHTML = parseMarkdown(messageContent);
    }
    
    const isImageAttachment = !!(attachmentData && attachmentData.type && attachmentData.type.startsWith("image/"));
    const hasTextContent = messageContent.trim().length > 0;

    if (hasTextContent) {
      quickCopyBtn.classList.remove("hidden");
      quickCopyBtn.title = "Copy text";
      quickCopyBtn.setAttribute("aria-label", "Copy text");
    } else if (isImageAttachment) {
      quickCopyBtn.classList.remove("hidden");
      quickCopyBtn.title = "Copy image";
      quickCopyBtn.setAttribute("aria-label", "Copy image");
    } else if (attachmentData) {
      quickCopyBtn.classList.remove("hidden");
      quickCopyBtn.title = "Copy file link";
      quickCopyBtn.setAttribute("aria-label", "Copy file link");
    } else {
      quickCopyBtn.classList.add("hidden");
    }

    editInput.value = messageContent;
    expiresLabel.textContent = message.expiresAt ? "..." : "Keep";

    const attachmentContainer = node.querySelector(".message-attachment-container");
    if (attachmentData) {
      if (quickDownloadBtn) quickDownloadBtn.classList.remove("hidden");
      if (quickShareBtn) {
        quickShareBtn.classList.remove("hidden");
        quickShareBtn.title = isImageAttachment ? "Share image" : "Share file";
        quickShareBtn.setAttribute("aria-label", quickShareBtn.title);
      }
      attachmentContainer.classList.remove("hidden");
      attachmentContainer.innerHTML = '';
      
      if (attachmentData.type.startsWith("image/")) {
        const wrapper = document.createElement("div");
        wrapper.className = "image-preview-wrapper";
        
        const img = document.createElement("img");
        img.src = attachmentData.data;
        img.alt = attachmentData.name;
        img.className = "message-image-preview";
        img.style.cursor = "pointer";
        img.decoding = "async";
        img.loading = "lazy";
        
        // Modal for full image
        img.onclick = () => openImageLightbox(attachmentData);
        
        // Inline Action buttons overlay (Copy + Share + Download)
        const overlayActions = document.createElement("div");
        overlayActions.className = "image-overlay-actions";

        const copyImgOverlayBtn = document.createElement("button");
        copyImgOverlayBtn.type = "button";
        copyImgOverlayBtn.className = "image-overlay-btn image-action-copy";
        copyImgOverlayBtn.title = "Copy image";
        copyImgOverlayBtn.setAttribute("aria-label", "Copy image");
        copyImgOverlayBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg> Copy';
        copyImgOverlayBtn.onclick = async (e) => {
          e.stopPropagation();
          await copyImageToClipboard(attachmentData.data, copyImgOverlayBtn);
        };

        const shareImgOverlayBtn = document.createElement("button");
        shareImgOverlayBtn.type = "button";
        shareImgOverlayBtn.className = "image-overlay-btn image-action-share";
        shareImgOverlayBtn.title = "Share image";
        shareImgOverlayBtn.setAttribute("aria-label", "Share image");
        shareImgOverlayBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg> Share';
        shareImgOverlayBtn.onclick = async (e) => {
          e.stopPropagation();
          await shareFileAttachment(attachmentData, shareImgOverlayBtn);
        };

        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = "image-overlay-btn image-action-download";
        dlBtn.title = "Download image";
        dlBtn.setAttribute("aria-label", "Download image");
        dlBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Download';
        dlBtn.onclick = async (e) => {
          e.stopPropagation();
          await triggerAttachmentDownload(attachmentData);
        };

        overlayActions.appendChild(copyImgOverlayBtn);
        overlayActions.appendChild(shareImgOverlayBtn);
        overlayActions.appendChild(dlBtn);
        wrapper.appendChild(img);
        wrapper.appendChild(overlayActions);
        attachmentContainer.appendChild(wrapper);
      } else if (attachmentData.type.startsWith("audio/")) {
        // Voice Note — custom inline audio player
        const player = document.createElement("div");
        player.className = "voice-note-player";

        const playBtn = document.createElement("button");
        playBtn.className = "voice-play-btn";
        playBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';

        const progressWrap = document.createElement("div");
        progressWrap.className = "voice-progress-wrap";

        const progressBar = document.createElement("div");
        progressBar.className = "voice-progress-bar";
        const progressFill = document.createElement("div");
        progressFill.className = "voice-progress-fill";
        progressBar.appendChild(progressFill);

        const timeLabel = document.createElement("div");
        timeLabel.className = "voice-time-label";
        const timeCurrent = document.createElement("span");
        timeCurrent.textContent = "0:00";
        const timeDuration = document.createElement("span");
        timeDuration.textContent = "0:00";
        timeLabel.append(timeCurrent, timeDuration);

        progressWrap.append(progressBar, timeLabel);
        player.append(playBtn, progressWrap);
        attachmentContainer.appendChild(player);

        // Audio element (hidden)
        const audio = new Audio(attachmentData.data);
        let isPlaying = false;
        let animFrame = null;

        const resetPlayUi = () => {
          isPlaying = false;
          cancelAnimationFrame(animFrame);
          playBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
        };
        if (message.id) {
          stopAudioPlayer(message.id);
          activeAudioPlayers.set(message.id, { audio, stopUi: resetPlayUi });
        }

        const fmtTime = (s) => {
          if (!isFinite(s)) return "0:00";
          const m = Math.floor(s / 60);
          const sec = Math.floor(s % 60);
          return `${m}:${String(sec).padStart(2, "0")}`;
        };

        audio.addEventListener("loadedmetadata", () => {
          if (audio.duration === Infinity) {
            // WebM MediaRecorder duration bug workaround
            audio.currentTime = Number.MAX_SAFE_INTEGER;
            audio.ontimeupdate = () => {
              audio.ontimeupdate = null;
              audio.currentTime = 0;
              timeDuration.textContent = fmtTime(audio.duration);
            };
          } else {
            timeDuration.textContent = fmtTime(audio.duration);
          }
        });

        const updateProgress = () => {
          if (!audio.duration) return;
          const pct = (audio.currentTime / audio.duration) * 100;
          progressFill.style.width = pct + "%";
          timeCurrent.textContent = fmtTime(audio.currentTime);
          if (isPlaying) animFrame = requestAnimationFrame(updateProgress);
        };

        playBtn.addEventListener("click", () => {
          if (isPlaying) {
            audio.pause();
            resetPlayUi();
          } else {
            // Pause any other playing voice note so clips don't overlap
            for (const [otherId, entry] of activeAudioPlayers.entries()) {
              if (otherId !== message.id && !entry.audio.paused) {
                entry.audio.pause();
                entry.stopUi();
              }
            }
            audio.play().catch(() => resetPlayUi());
            isPlaying = true;
            playBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
            updateProgress();
          }
        });

        audio.addEventListener("pause", () => {
          if (isPlaying && !audio.ended) {
            resetPlayUi();
          }
        });

        audio.addEventListener("ended", () => {
          resetPlayUi();
          progressFill.style.width = "0%";
          timeCurrent.textContent = "0:00";
        });

        // Click-to-seek on progress bar
        progressBar.addEventListener("click", (e) => {
          if (!audio.duration) return;
          const rect = progressBar.getBoundingClientRect();
          const pct = (e.clientX - rect.left) / rect.width;
          audio.currentTime = pct * audio.duration;
          progressFill.style.width = (pct * 100) + "%";
          timeCurrent.textContent = fmtTime(audio.currentTime);
        });


      } else {
        const fileBox = document.createElement("div");
        fileBox.className = "message-file-box";
        
        const fileHeader = document.createElement("div");
        fileHeader.className = "file-header";

        const fileIcon = document.createElement("span");
        fileIcon.className = "file-icon";
        fileIcon.textContent = getFileEmoji(attachmentData.name, attachmentData.type);
        
        const fileName = document.createElement("span");
        fileName.className = "file-name";
        fileName.textContent = attachmentData.name;
        fileName.title = attachmentData.name;

        fileHeader.append(fileIcon, fileName);

        const fileActions = document.createElement("div");
        fileActions.className = "file-actions";

        const copyFileBtn = document.createElement("button");
        copyFileBtn.type = "button";
        copyFileBtn.className = "file-action-btn file-copy-btn";
        copyFileBtn.title = "Copy secure link for WhatsApp/Telegram";
        copyFileBtn.setAttribute("aria-label", "Copy link");
        copyFileBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg> Copy Link';
        copyFileBtn.onclick = async (e) => {
          e.preventDefault();
          await copyFileAttachment(attachmentData, copyFileBtn);
        };

        const shareFileBtn = document.createElement("button");
        shareFileBtn.type = "button";
        shareFileBtn.className = "file-action-btn file-share-btn";
        shareFileBtn.title = "Share file via WhatsApp, AirDrop, etc.";
        shareFileBtn.setAttribute("aria-label", "Share file");
        shareFileBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg> Share';
        shareFileBtn.onclick = async (e) => {
          e.preventDefault();
          await shareFileAttachment(attachmentData, shareFileBtn);
        };

        const downloadBtn = document.createElement("a");
        downloadBtn.className = "file-action-btn file-download-btn";
        downloadBtn.title = "Download file";
        downloadBtn.setAttribute("aria-label", "Download file");
        downloadBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Download';
        downloadBtn.href = "#";
        downloadBtn.onclick = async (e) => {
          e.preventDefault();
          await triggerAttachmentDownload(attachmentData);
        };
        
        fileActions.append(copyFileBtn, shareFileBtn, downloadBtn);
        const fileDetail = document.createElement('p');
        fileDetail.className = 'attachment-detail';
        const fileSummary = window.ShareliAttachments.summary(message.text);
        fileDetail.textContent = `${window.ShareliAttachments.kind(fileSummary)}${fileSummary?.size !== null && fileSummary?.size !== undefined ? ' · ' + (formatFileSize(fileSummary.size) || '0 B') : ''}`;
        fileBox.append(fileHeader, fileDetail, fileActions);
        const inlinePreview = createAttachmentTextPreview(fileSummary);
        if (inlinePreview) fileBox.append(inlinePreview);
        attachmentContainer.appendChild(fileBox);
      }
    } else {
      attachmentContainer.classList.add("hidden");
      if (quickDownloadBtn) quickDownloadBtn.classList.add("hidden");
      if (quickShareBtn) quickShareBtn.classList.add("hidden");
    }

    if (message.deferred) {
      text.replaceChildren();
      const info = message.fileInfo;
      const category = window.ShareliAttachments.kind(info);
      const card = document.createElement('div'); card.className = 'attachment-preview';
      const badge = document.createElement('span'); badge.className = 'attachment-kind'; badge.textContent = category.toUpperCase();
      const title = document.createElement('strong'); title.className = 'attachment-name';
      title.textContent = info?.name || 'Receiving shared content'; title.title = title.textContent;
      const description = document.createElement('p'); description.className = 'attachment-detail';
      description.textContent = info ? `${category}${info.size !== null ? ' · ' + (formatFileSize(info.size) || '0 B') : ''}` : 'Preparing your message or file…';
      const hint = document.createElement('p'); hint.className = 'attachment-hint';
      hint.setAttribute('role', 'status');
      hint.textContent = dataSaverEnabled() ? 'Data saver is on.' : 'Receiving automatically…';
      card.dataset.transferKey = attachmentKey(currentRoomId, message);
      const loadButton = document.createElement('button');
      loadButton.type = 'button'; loadButton.className = 'secondary-action load-attachment';
      loadButton.hidden = !dataSaverEnabled();
      loadButton.textContent = 'Receive file';
      loadButton.addEventListener('click', () => requestAttachment(message, true));
      card.append(badge, title, description);
      const inlinePreview = createAttachmentTextPreview(info);
      if (inlinePreview) card.append(inlinePreview);
      card.append(loadButton, hint); text.append(card);
      observeAttachment(message, card);
      if (editButton) editButton.style.display = 'none';
    }

    if (menuBtn && dropdown) {
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const isPinnedNow = pinnedMessageIds.includes(message.id);
        if (pinButton) {
          pinButton.textContent = isPinnedNow ? "Unpin" : "Pin";
          pinButton.title = isPinnedNow ? "Unpin this note" : "Pin note to top";
          pinButton.setAttribute("aria-label", isPinnedNow ? "Unpin this note" : "Pin note to top");
        }
        document.querySelectorAll('.msg-dropdown').forEach(d => {
          if (d !== dropdown) d.classList.add('hidden');
        });
        dropdown.classList.toggle('hidden');
      });
    }

    if (copyButton) {
      if (!hasTextContent && isImageAttachment) {
        copyButton.textContent = "Copy image";
        copyButton.dataset.defaultLabel = "Copy image";
        copyButton.addEventListener("click", () => {
          copyImageToClipboard(attachmentData.data, copyButton);
          dropdown.classList.add('hidden');
        });
      } else if (!hasTextContent && attachmentData) {
        copyButton.textContent = "Copy file link";
        copyButton.dataset.defaultLabel = "Copy file link";
        copyButton.addEventListener("click", () => {
          copyFileAttachment(attachmentData, copyButton);
          dropdown.classList.add('hidden');
        });
      } else if (hasTextContent) {
        copyButton.textContent = "Copy text";
        copyButton.dataset.defaultLabel = "Copy text";
        copyButton.addEventListener("click", () => {
          copyText(formatMessageForCopy(message), copyButton);
          dropdown.classList.add('hidden');
        });
      } else {
        copyButton.style.display = "none";
      }
    }

    if (copyImageBtn) {
      if (hasTextContent && isImageAttachment) {
        copyImageBtn.classList.remove("hidden");
        copyImageBtn.addEventListener("click", () => {
          copyImageToClipboard(attachmentData.data, copyImageBtn);
          dropdown.classList.add('hidden');
        });
      } else {
        copyImageBtn.classList.add("hidden");
      }
    }

    if (shareAttachmentBtn) {
      if (attachmentData) {
        shareAttachmentBtn.classList.remove("hidden");
        shareAttachmentBtn.textContent = isImageAttachment ? "Share image" : "Share file";
        shareAttachmentBtn.addEventListener("click", () => {
          shareFileAttachment(attachmentData, shareAttachmentBtn);
          dropdown.classList.add('hidden');
        });
      } else {
        shareAttachmentBtn.classList.add("hidden");
      }
    }

    if (quickCopyBtn) {
      quickCopyBtn.addEventListener("click", () => {
        if (hasTextContent) {
          copyText(formatMessageForCopy(message), quickCopyBtn);
        } else if (isImageAttachment) {
          copyImageToClipboard(attachmentData.data, quickCopyBtn);
        } else if (attachmentData) {
          copyFileAttachment(attachmentData, quickCopyBtn);
        }
      });
    }

    if (quickShareBtn && attachmentData) {
      quickShareBtn.addEventListener("click", () => {
        shareFileAttachment(attachmentData, quickShareBtn);
      });
    }

    if (quickDownloadBtn && attachmentData) {
      quickDownloadBtn.addEventListener("click", async () => {
        await triggerAttachmentDownload(attachmentData);
      });
    }

    editButton.addEventListener("click", () => {
      if (editButton.disabled) return;
      editForm.hidden = false;
      text.hidden = true;
      dropdown.classList.add('hidden');
      editInput.focus();
    });

    cancelButton.addEventListener("click", () => {
      editForm.hidden = true;
      text.hidden = false;
      editInput.value = messageContent;
    });

    editForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const nextText = editInput.value.trim();
      if (!nextText && !attachmentData) return;
      
      const submitBtn = editForm.querySelector('button[type="submit"]');
      const cancelBtn = editForm.querySelector('.cancel-edit');
      const originalText = submitBtn.textContent;
      
      try {
        submitBtn.disabled = true;
        cancelBtn.disabled = true;
        submitBtn.textContent = "Saving...";
        
        let editPayloadData = nextText;
        if (attachmentData || nextText.startsWith('{"__v":1')) {
          editPayloadData = JSON.stringify({
            __v: 1,
            text: nextText,
            file: attachmentData
          });
        }
        
        const encryptedText = await encryptText(editPayloadData);
        send({ type: "update", id: message.id, text: encryptedText });
        showToast("Edit submitted. Waiting for room update.");
        editForm.hidden = true;
        text.hidden = false;
      } catch (err) {
        console.error("Edit failed:", err);
        showToast("Failed to save edit.");
      } finally {
        submitBtn.disabled = false;
        cancelBtn.disabled = false;
        submitBtn.textContent = originalText;
      }
    });

    deleteButton.addEventListener("click", () => {
      // Show a styled inline confirmation instead of browser confirm()
      const confirmOverlay = document.createElement("div");
      confirmOverlay.className = "delete-confirm-overlay";
      confirmOverlay.innerHTML = `
        <div class="delete-confirm-box">
          <p>Delete this message?</p>
          <span class="delete-confirm-hint">This cannot be undone.</span>
          <div class="delete-confirm-actions">
            <button class="delete-confirm-cancel">Cancel</button>
            <button class="delete-confirm-yes">Delete</button>
          </div>
        </div>
      `;
      node.style.position = "relative";
      node.appendChild(confirmOverlay);
      
      confirmOverlay.querySelector(".delete-confirm-cancel").addEventListener("click", (e) => {
        e.stopPropagation();
        confirmOverlay.remove();
      });
      confirmOverlay.querySelector(".delete-confirm-yes").addEventListener("click", (e) => {
        e.stopPropagation();
        send({ type: "delete", id: message.id });
        confirmOverlay.remove();
      });
      
      dropdown.classList.add('hidden');
    });
    
    replyButton.addEventListener("click", () => {
      setReplyingTo(message);
      dropdown.classList.add('hidden');
    });

    pinButton.addEventListener("click", () => {
      const isPinnedNow = pinnedMessageIds.includes(message.id);
      if (isPinnedNow) {
        pinnedMessageIds = pinnedMessageIds.filter(id => id !== message.id);
        if (currentPinnedIndex >= pinnedMessageIds.length) {
          currentPinnedIndex = Math.max(0, pinnedMessageIds.length - 1);
        }
        send({ type: "unpin", id: message.id });
        showToast("Note unpinned.");
      } else {
        pinnedMessageIds = [message.id, ...pinnedMessageIds.filter(id => id !== message.id)];
        currentPinnedIndex = 0; // Focus on the newly pinned note
        send({ type: "pin", id: message.id });
        showToast("Note pinned to top.");
      }
      renderMessages();
      renderPinnedMessage();
      dropdown.classList.add('hidden');
    });

    if (existingNode) {
      existingNode.replaceWith(node);
    } else {
      messagesEl.append(node);
    }
  }

  const usedCodeIds = new Set(Array.from(document.querySelectorAll('[data-code-id]'), node => node.dataset.codeId));
  for (const id of codeSnippetStore.keys()) if (!usedCodeIds.has(id)) codeSnippetStore.delete(id);
  for (const id of reportedSeenIds) if (!messageIdSet.has(id)) reportedSeenIds.delete(id);
  refreshAttachmentStatuses();
  updateCountdowns();
}

function renderTypingDrafts() {
  typingPreviews.innerHTML = "";

  const visibleDrafts = typingDrafts.filter((draft) => draft.id !== clientId && !isSenderBlocked(draft.id) && draft.text);
  if (visibleDrafts.length === 0) return;

  for (const draft of visibleDrafts) {
    const item = document.createElement("article");
    item.className = "typing-card";

    const avatar = document.createElement("span");
    avatar.className = "avatar";
    const dColor = draft.authorColor || "#6366f1";
    avatar.style.background = /^#(?:[0-9a-fA-F]{3}){1,2}$|^hsl\(\s*\d+(?:deg)?[\s,]+\d+%[\s,]+\d+%\s*\)$/.test(dColor) ? dColor : "#6366f1";

    const body = document.createElement("div");
    const heading = document.createElement("strong");
    const text = document.createElement("p");

    heading.textContent = `${draft.authorName || "Guest"} is typing...`;
    text.textContent = draft.text ? draft.text.slice(0, 150) : "";

    body.append(heading, text);
    item.append(avatar, body);
    typingPreviews.append(item);
  }
}

function updateOwnLivePreview() {
  // Obsolete live preview kept hidden to prevent main-thread freeze and mobile GPU texture crashes on large paste
  if (livePreview) livePreview.hidden = true;
}

function typingPreviewEnabled() {
  return document.getElementById('live-preview-toggle')?.checked === true;
}

let lastTypingSentText = "";
let lastTypingSentTime = 0;

async function sendTypingSoon() {
  clearTimeout(typingTimer);
  const text = messageInput.value;
  const roomAtStart = currentRoomId;
  const sourceSocket = socket;
  typingTimer = setTimeout(async () => {
    if (sourceSocket !== socket || roomAtStart !== currentRoomId || text !== messageInput.value) return;
    // Cap typing preview snippet to 150 chars to avoid encrypting/broadcasting 50KB code blocks
    const snippet = text.slice(0, 150);
    if (snippet === lastTypingSentText && Date.now() - lastTypingSentTime < 2000) return;
    lastTypingSentText = snippet;
    lastTypingSentTime = Date.now();
    if (!typingPreviewEnabled()) return;
    try {
      const encrypted = await encryptText(snippet);
      if (sourceSocket === socket && roomAtStart === currentRoomId && text === messageInput.value && typingPreviewEnabled()) send({ type: "typing", text: encrypted });
    } catch { /* A failed preview never sends plaintext. The composer remains usable. */ }
  }, 300);
}

let lastRenderedPresenceKey = "";
function renderPeople(users, count) {
  const safeUsers = Array.isArray(users) ? users : [];
  const nextKey = `${count}|${clientId}|${safeUsers.map(u => `${u.id}:${u.name}:${u.color}:${u.isDevAdmin ? 1 : 0}`).join(",")}`;
  if (nextKey === lastRenderedPresenceKey) return;
  lastRenderedPresenceKey = nextKey;

  peopleCount.textContent = `${count} ${count === 1 ? "person" : "people"}`;
  const fragment = document.createDocumentFragment();

  for (const user of safeUsers) {
    const item = document.createElement("div");
    item.className = "person";

    const avatar = document.createElement("span");
    avatar.className = "avatar";
    const uColor = user.color || "#6366f1";
    avatar.style.background = /^#(?:[0-9a-fA-F]{3}){1,2}$|^hsl\(\s*\d+(?:deg)?[\s,]+\d+%[\s,]+\d+%\s*\)$/.test(uColor) ? uColor : "#6366f1";

    const name = document.createElement("span");
    name.className = "person-name";
    name.textContent = user.name || "Guest";

    if (user.id === clientId) {
      const youBadge = document.createElement("span");
      youBadge.className = "you-badge";
      youBadge.textContent = "YOU";
      name.append(document.createTextNode(" "), youBadge);
    }

    if (user.isDevAdmin) {
      const badge = document.createElement("span");
      badge.className = "dev-admin-badge";
      badge.innerHTML = "✓ DEV";
      badge.title = "Verified Developer";
      name.append(document.createTextNode(" "), badge);
    }

    item.append(avatar, name);
    fragment.append(item);
  }
  peopleList.replaceChildren(fragment);
}

// Sidebar toggle logic
function toggleSidebar() {
  const opened = sidebar?.classList.toggle('open');
  requestAnimationFrame(() => (opened ? closeSidebarBtn : toggleSidebarBtn)?.focus());
  if (sidebarOverlay) {
    sidebarOverlay.classList.toggle('hidden');
    sidebarOverlay.classList.toggle('active');
  }
}

if (toggleSidebarBtn) toggleSidebarBtn.addEventListener('click', toggleSidebar);
if (closeSidebarBtn) closeSidebarBtn.addEventListener('click', toggleSidebar);
if (sidebarOverlay) sidebarOverlay.addEventListener('click', toggleSidebar);

// Board Menu Dropdown
if (boardMenuBtn && boardMenu) {
  boardMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    boardMenu.classList.toggle('hidden');
  });
  const menuItems = () => [...boardMenu.querySelectorAll('[role="menuitem"]')].filter(el => !el.disabled && el.getClientRects().length);
  new MutationObserver(() => {
    boardMenuBtn.setAttribute('aria-expanded', String(!boardMenu.classList.contains('hidden')));
  }).observe(boardMenu, { attributes: true, attributeFilter: ['class'] });
  boardMenuBtn.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    boardMenu.classList.remove('hidden');
    menuItems().at(event.key === 'ArrowUp' ? -1 : 0)?.focus();
  });
  boardMenu.addEventListener('keydown', event => {
    const items = menuItems();
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      event.preventDefault();
      items[(items.indexOf(document.activeElement) + step + items.length) % items.length]?.focus();
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !boardMenu.classList.contains('hidden')) {
      boardMenu.classList.add('hidden');
      boardMenuBtn.focus();
    }
  });
  boardMenu.parentElement.addEventListener('focusout', event => {
    if (!boardMenu.parentElement.contains(event.relatedTarget)) boardMenu.classList.add('hidden');
  });
}

function setReplyingTo(message) {
  replyingToMessage = message;
  if (message) {
    replyBanner.classList.remove('hidden');
    replyAuthor.textContent = message.authorName || "Guest";
    replySnippet.textContent = getMessageSnippet(message, 60);
    messageInput.focus();
  } else {
    replyBanner.classList.add('hidden');
  }
}

if (cancelReplyBtn) {
  cancelReplyBtn.addEventListener('click', () => setReplyingTo(null));
}

// Utility: Format bytes into human-readable string
function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Real-Time Upload Progress Controller
const uploadProgress = {
  get container() { return document.getElementById("file-progress-container"); },
  get nameEl() { return document.getElementById("file-progress-filename"); },
  get percentEl() { return document.getElementById("file-progress-percent"); },
  get barEl() { return document.getElementById("file-progress-bar"); },
  get statusEl() { return document.getElementById("file-progress-status"); },
  get sizeEl() { return document.getElementById("file-progress-size"); },

  show(filename, sizeBytes, initialStatus = "Encrypting & preparing...", icon = "📎") {
    if (this.container) {
      this.container.classList.remove("hidden");
      const iconEl = this.container.querySelector(".file-progress-icon");
      if (iconEl) iconEl.textContent = icon;
    }
    if (this.nameEl) this.nameEl.textContent = filename || "File";
    if (this.sizeEl) this.sizeEl.textContent = sizeBytes ? formatFileSize(sizeBytes) : "";
    this.update(0, initialStatus);
  },

  update(percent, statusText) {
    const p = Math.min(100, Math.max(0, Math.round(percent)));
    if (this.barEl) this.barEl.style.width = `${p}%`;
    if (this.percentEl) this.percentEl.textContent = `${p}%`;
    if (statusText && this.statusEl) this.statusEl.textContent = statusText;
  },

  complete(statusText = "Upload complete!") {
    this.update(100, statusText);
    setTimeout(() => this.hide(), 1200);
  },

  hide() {
    if (this.container) this.container.classList.add("hidden");
    this.update(0, "");
  }
};

// Attachment Logic
const DRAFT_EXTENSION_KINDS = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", svg: "image", bmp: "image", ico: "image", heic: "image", heif: "image",
  mp4: "video", webm: "video", mov: "video", mkv: "video", avi: "video", m4v: "video",
  mp3: "audio", wav: "audio", ogg: "audio", flac: "audio", aac: "audio", m4a: "audio", opus: "audio",
  pdf: "pdf",
  zip: "archive", rar: "archive", "7z": "archive", tar: "archive", gz: "archive", tgz: "archive", bz2: "archive", xz: "archive",
  xls: "sheet", xlsx: "sheet", csv: "sheet", tsv: "sheet", ods: "sheet",
  doc: "doc", docx: "doc", odt: "doc", rtf: "doc", txt: "doc", md: "doc", log: "doc", ppt: "doc", pptx: "doc", key: "doc",
  js: "code", mjs: "code", cjs: "code", ts: "code", tsx: "code", jsx: "code", py: "code", java: "code", c: "code", cpp: "code", h: "code", hpp: "code",
  css: "code", scss: "code", html: "code", json: "code", yaml: "code", yml: "code", xml: "code", sh: "code", bash: "code", sql: "code", rs: "code", go: "code", php: "code", rb: "code", swift: "code", kt: "code"
};

const DRAFT_FILE_ICONS = {
  image: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  video: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="14" height="14" rx="2"/><polygon points="22 7 16 12 22 17 22 7"/></svg>',
  audio: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>',
  pdf: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M9 15h6"/><path d="M9 11h3"/></svg>',
  code: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  archive: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>',
  sheet: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/></svg>',
  doc: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  file: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>'
};

const DRAFT_ZOOM_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

let draftAttachmentToken = 0;

function describeDraftAttachment(attachment) {
  const name = attachment?.name || "File";
  const mime = (attachment?.type || "").toLowerCase();
  const dotIdx = name.lastIndexOf(".");
  const rawExt = dotIdx > 0 && dotIdx < name.length - 1 ? name.slice(dotIdx + 1) : "";
  const cleanExt = /^[a-z0-9]{1,8}$/i.test(rawExt) ? rawExt.toLowerCase() : "";

  let kind = DRAFT_EXTENSION_KINDS[cleanExt] || "file";
  if (mime.startsWith("image/")) kind = "image";
  else if (mime.startsWith("video/")) kind = "video";
  else if (mime.startsWith("audio/")) kind = "audio";
  else if (mime === "application/pdf") kind = "pdf";
  else if (kind === "file" && mime.startsWith("text/")) kind = "doc";

  const mimeSubtype = (mime.split("/")[1] || "").split(";")[0].replace(/^x-/, "");
  const badge = cleanExt
    ? cleanExt.slice(0, 6).toUpperCase()
    : (mimeSubtype && mimeSubtype !== "octet-stream" ? mimeSubtype.slice(0, 6).toUpperCase() : kind.toUpperCase());

  const sizeBytes = Number(attachment?.size);
  const sizeLabel = Number.isFinite(sizeBytes) && sizeBytes >= 0
    ? (sizeBytes === 0 ? "0 B" : formatFileSize(sizeBytes))
    : "";

  return { kind, badge, sizeLabel };
}

function resetAttachmentPreviewDom() {
  draftAttachmentToken++;
  if (attachmentPreview) attachmentPreview.classList.add("hidden");
  if (attachmentThumb) {
    attachmentThumb.classList.remove("is-image");
    delete attachmentThumb.dataset.kind;
    attachmentThumb.replaceChildren();
  }
  if (attachmentName) {
    attachmentName.textContent = "";
    attachmentName.removeAttribute("title");
  }
  if (attachmentBadge) {
    attachmentBadge.textContent = "";
    delete attachmentBadge.dataset.kind;
  }
  if (attachmentDetails) attachmentDetails.textContent = "";
}

function renderDraftAttachment(attachment, opToken) {
  if (!attachmentPreview || !attachment) return;
  const meta = describeDraftAttachment(attachment);
  const fallbackIcon = DRAFT_FILE_ICONS[meta.kind] || DRAFT_FILE_ICONS.file;

  if (attachmentName) {
    attachmentName.textContent = attachment.name;
    attachmentName.title = attachment.name;
  }
  if (attachmentBadge) {
    attachmentBadge.textContent = meta.badge;
    attachmentBadge.dataset.kind = meta.kind;
  }
  if (attachmentDetails) {
    attachmentDetails.textContent = meta.sizeLabel || "Ready to send";
  }

  if (attachmentThumb) {
    attachmentThumb.dataset.kind = meta.kind;
    attachmentThumb.replaceChildren();

    if (meta.kind === "image" && typeof attachment.data === "string" && attachment.data.startsWith("data:")) {
      attachmentThumb.classList.add("is-image");
      const thumbBtn = document.createElement("button");
      thumbBtn.type = "button";
      thumbBtn.className = "draft-thumb-preview-btn";
      thumbBtn.setAttribute("aria-label", `Preview ${attachment.name}`);
      thumbBtn.title = "Click to preview full image";

      const img = document.createElement("img");
      img.className = "draft-attachment-img";
      img.src = attachment.data;
      img.alt = attachment.name;
      img.decoding = "async";

      img.onload = () => {
        if (opToken !== draftAttachmentToken || !attachmentDetails) return;
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          const dims = `${img.naturalWidth}×${img.naturalHeight}`;
          attachmentDetails.textContent = meta.sizeLabel ? `${meta.sizeLabel} · ${dims}` : dims;
        }
      };
      img.onerror = () => {
        if (opToken !== draftAttachmentToken || !attachmentThumb) return;
        attachmentThumb.classList.remove("is-image");
        attachmentThumb.innerHTML = DRAFT_FILE_ICONS.image;
      };

      const zoomOverlay = document.createElement("span");
      zoomOverlay.className = "draft-thumb-zoom";
      zoomOverlay.innerHTML = DRAFT_ZOOM_ICON;

      thumbBtn.addEventListener("click", () => openImageLightbox(attachment));
      thumbBtn.append(img, zoomOverlay);
      attachmentThumb.appendChild(thumbBtn);
    } else {
      attachmentThumb.classList.remove("is-image");
      attachmentThumb.innerHTML = fallbackIcon;
    }
  }

  attachmentPreview.classList.remove("hidden");
}

async function processFile(file) {
  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    showToast(`⛔ You are muted. Please wait ${remaining}s.`);
    return;
  }
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    showToast("File is too large! Maximum is 5MB.");
    return;
  }

  const opToken = ++draftAttachmentToken;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (opToken !== draftAttachmentToken) {
        resolve();
        return;
      }
      currentAttachment = {
        name: file.name || "Pasted Image",
        type: file.type || "application/octet-stream",
        size: file.size,
        data: e.target.result // base64 data url
      };
      renderDraftAttachment(currentAttachment, opToken);
      updateSendState();
      resolve();
    };
    reader.onerror = () => resolve(); // prevent hanging on error
    reader.readAsDataURL(file);
  });
}

function clearAttachment() {
  currentAttachment = null;
  resetAttachmentPreviewDom();
  updateSendState();
}

async function sendSingleFile(file, replyToId = null, progressOffset = 0, progressSpan = 100, labelPrefix = "") {
  const sendRoom = currentRoomId;
  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    showToast(`⛔ You are muted. Please wait ${remaining}s.`);
    uploadProgress.hide();
    return false;
  }
  if (!file) return false;
  if (file.size > 5 * 1024 * 1024) {
    showToast(`"${file.name}" is too large (max 5MB), skipped.`);
    return false;
  }

  const prefix = labelPrefix ? `${labelPrefix} ` : "";
  uploadProgress.show(file.name, file.size, `${prefix}Reading file...`);

  // 1. Wait for connection (handles mobile sleep/resume during file picker)
  const connected = await waitForConnection(10000);
  if (!connected) {
    uploadProgress.hide();
    showToast("⚠️ Network problem. Waiting for connection...");
    return false;
  }

  // 2. Read file to Base64 Data URL with progress tracking
  const attachment = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        const readP = progressOffset + (e.loaded / e.total) * (progressSpan * 0.25);
        uploadProgress.update(readP, `${prefix}Reading file (${Math.round((e.loaded / e.total) * 100)}%)...`);
      }
    };
    reader.onload = (e) => resolve({
      name: file.name || "File",
      type: file.type || "application/octet-stream",
      data: e.target.result
    });
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });

  if (!attachment || !attachment.data) {
    uploadProgress.hide();
    showToast(`Could not read "${file.name}"`);
    return false;
  }

  // 3. Encrypt payload (pipeline R2 ticket allocation in parallel when ready)
  const encryptStartP = progressOffset + progressSpan * 0.25;
  uploadProgress.update(encryptStartP, `${prefix}Encrypting with AES-GCM (Zero-Knowledge)...`);
  await new Promise(r => setTimeout(r, 15)); // Yield to paint
  const payloadData = JSON.stringify({
    __v: 1,
    text: "",
    file: attachment
  });
  const earlyTicketPromise = startEarlyUploadTicket(payloadData, sendRoom);
  const encrypted = await encryptTextWithBytes(payloadData);
  const encryptedText = encrypted.text;
  
  const uploadStartP = progressOffset + progressSpan * 0.45;
  uploadProgress.update(uploadStartP, `${prefix}Sending over secure connection...`);

  const expiresInMs = Number(expirySelect.value);
  const now = Date.now();
  const pendingId = "temp-" + now + "-" + generateSecureToken().slice(0, 12);

  const payload = {
    type: "create",
    text: encryptedText,
    attachmentMeta: await encryptAttachmentSummary(payloadData),
    isFile: true,
    clientMsgId: pendingId,
    expiresInMs
  };
  if (replyToId) {
    payload.replyTo = replyToId;
  }

  // 4. Send via WebSocket & register optimistic message BEFORE awaiting buffer drainage
  if (sendRoom !== currentRoomId) throw new Error('Room changed during file preparation. Please select the file again.');
  if (!await sendCreate(payload, sendRoom, { rawBytes: encrypted.rawBytes, ticketPromise: earlyTicketPromise })) {
    uploadProgress.hide();
    return false;
  }

  const tempMessage = {
    id: pendingId,
    text: payloadData,
    isFile: true,
    expiresInMs,
    authorId: clientId,
    authorName: nameInput.value || preferences.getItem("shareTextLiveName") || "You",
    authorColor: myColor,
    replyTo: replyToId,
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
    isPending: true
  };
  registerPendingMessage(tempMessage, getPendingTimeoutMs(true, encryptedText.length));
  messages.push(tempMessage);
  renderMessages();

  // Monitor WebSocket network buffer
  if (socket && typeof socket.bufferedAmount === "number" && socket.bufferedAmount > 0) {
    const startBuffered = socket.bufferedAmount;
    const maxBufferWait = Date.now() + 120000;
    await new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        const currentBuffered = socket ? socket.bufferedAmount : 0;
        const sent = startBuffered - currentBuffered;
        const networkP = uploadStartP + (sent / startBuffered) * (progressSpan * 0.50);
        uploadProgress.update(networkP, `${prefix}Uploading: ${Math.round(networkP)}%`);
        if (currentBuffered <= 0 || !socket || socket.readyState !== WebSocket.OPEN || Date.now() > maxBufferWait) {
          clearInterval(checkInterval);
          resolve();
        }
      }, 50);
    });
  }

  uploadProgress.update(progressOffset + progressSpan * 0.95, `${prefix}Waiting for confirmation...`);
  const accepted = await tempMessage._delivery;
  if (progressSpan === 100) {
    if (accepted) uploadProgress.complete("Sent!");
    else uploadProgress.hide();
  }
  // A queued-but-unconfirmed message is kept with its original retry ID.
  if (!accepted) showToast('Delivery not confirmed. Use Retry on the message.');
  return accepted;
}

const MAX_FILES_PER_BATCH = 15;
let activeBatchRejectionHandler = null;

async function sendMultipleFiles(files) {
  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    showToast(`⛔ You are muted. Please wait ${remaining}s.`);
    return;
  }
  if (!files || !files.length) return;

  shareButton.innerHTML = SPINNER_SVG;
  shareButton.disabled = true;
  messageInput.disabled = true;
  if (attachButton) attachButton.disabled = true;
  if (attachPhotoBtn) attachPhotoBtn.disabled = true;

  let batchRejectedReason = null;
  activeBatchRejectionHandler = (reason) => {
    batchRejectedReason = reason;
  };

  try {
    let sentCount = 0;
    const sizeValidFiles = files.filter(f => {
      if (f.size > 5 * 1024 * 1024) {
        showToast(`"${f.name}" is too large (max 5MB), skipped.`);
        return false;
      }
      return true;
    });

    if (sizeValidFiles.length === 0) return;

    let validFiles = sizeValidFiles;
    let skippedByBatchCap = 0;
    if (sizeValidFiles.length > MAX_FILES_PER_BATCH) {
      skippedByBatchCap = sizeValidFiles.length - MAX_FILES_PER_BATCH;
      validFiles = sizeValidFiles.slice(0, MAX_FILES_PER_BATCH);
      showToast(`⚠️ Limit is ${MAX_FILES_PER_BATCH} files per 30s. Sending first ${MAX_FILES_PER_BATCH} (${skippedByBatchCap} skipped).`, 4500);
    }

    for (let i = 0; i < validFiles.length; i++) {
      if (isUserMuted() || batchRejectedReason) {
        break;
      }

      const file = validFiles[i];
      const progressOffset = (i / validFiles.length) * 100;
      const progressSpan = (1 / validFiles.length) * 100;
      const labelPrefix = `(${i + 1}/${validFiles.length})`;

      let ok = await sendSingleFile(file, replyingToMessage ? replyingToMessage.id : null, progressOffset, progressSpan, labelPrefix);
      if (!ok) {
        if (isUserMuted() || batchRejectedReason) break;
        // Stop this batch; the retained message offers an idempotent manual retry.
        break;
      }

      if (ok) {
        // Small delay between uploads to allow WebSocket buffer and server reply to settle
        await new Promise(r => setTimeout(r, 200));
        if (batchRejectedReason) {
          break;
        }
        sentCount++;
      } else {
        showToast(`Failed to send "${file.name}". Network error.`);
      }
    }

    if (batchRejectedReason) {
      uploadProgress.hide();
      showToast(sentCount > 0 ? `Sent ${sentCount} of ${validFiles.length} files (${batchRejectedReason})` : batchRejectedReason, 4500);
      setTimeout(scrollToBottom, 50);
    } else if (sentCount > 0) {
      uploadProgress.complete(sentCount === 1 ? "File sent!" : `All ${sentCount} files sent!`);
      setReplyingTo(null);
      if (skippedByBatchCap > 0) {
        showToast(`Sent ${sentCount} files. ${skippedByBatchCap} skipped (15 files / 30s limit).`, 4500);
      } else if (sentCount === validFiles.length) {
        showToast(sentCount === 1 ? "File sent!" : `All ${sentCount} files sent!`);
      } else {
        showToast(`${sentCount} of ${validFiles.length} files sent.`);
      }
      setTimeout(scrollToBottom, 50);
    }
  } catch (err) {
    console.error("Error sending multiple files:", err);
    uploadProgress.hide();
    showToast("Error sending files. Please try again.");
  } finally {
    activeBatchRejectionHandler = null;
    resetSendButtonState();
  }
}

if (attachButton && fileInput) {
  attachButton.addEventListener("click", () => {
    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      return;
    }
    fileInput.click();
  });

  // Prevent Enter on the attach button from re-opening file picker
  // Instead, submit the form (send the message) if ready
  attachButton.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (!shareButton.disabled && !isUserMuted()) {
        messageForm.requestSubmit();
      }
    }
  });
  
  fileInput.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files);
    fileInput.value = ""; // Reset immediately
    if (!files.length) return;

    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      return;
    }

    if (files.length === 1) {
      // Single file: attach normally, let user add text and press send
      await processFile(files[0]);
      messageInput.focus();
    } else {
      // Multiple files: send sequentially with progress and connection safety
      await sendMultipleFiles(files);
      messageInput.focus();
    }
  });
}

if (attachPhotoBtn && imageInput) {
  attachPhotoBtn.addEventListener("click", () => {
    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      return;
    }
    imageInput.click();
  });
  imageInput.addEventListener("change", async (e) => {
    const files = Array.from(e.target.files);
    imageInput.value = "";
    if (!files.length) return;

    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      return;
    }

    if (files.length === 1) {
      await processFile(files[0]);
      messageInput.focus();
    } else {
      await sendMultipleFiles(files);
      messageInput.focus();
    }
  });
}

if (removeAttachmentBtn) {
  removeAttachmentBtn.addEventListener("click", () => {
    clearAttachment();
  });
}

// Handle drop and paste globally for attachments
document.addEventListener("paste", async (e) => {
  const clipboardData = e.clipboardData || (e.originalEvent && e.originalEvent.clipboardData);
  if (!clipboardData) return;
  // If clipboard does not contain files, exit immediately without inspecting items
  if (clipboardData.types && !clipboardData.types.includes('Files')) return;

  const items = clipboardData.items;
  if (!items) return;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === 'file') {
      if (isUserMuted()) {
        const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
        showToast(`⛔ You are muted. Please wait ${remaining}s.`);
        return;
      }
      const blob = item.getAsFile();
      if (blob) {
        await processFile(blob);
        return;
      }
    }
  }
});

const dragOverlay = document.getElementById("drag-overlay");

document.addEventListener("dragenter", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (isUserMuted()) return;
  if (e.dataTransfer.types && e.dataTransfer.types.includes("Files")) {
    if (dragOverlay) dragOverlay.classList.remove("hidden");
  }
});

document.addEventListener("dragover", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (isUserMuted()) return;
  if (e.dataTransfer.types && e.dataTransfer.types.includes("Files")) {
    e.dataTransfer.dropEffect = 'copy';
  }
});

document.addEventListener("dragleave", (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (dragOverlay && e.relatedTarget === null) {
    dragOverlay.classList.add("hidden");
  }
});

document.addEventListener("drop", async (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (dragOverlay) dragOverlay.classList.add("hidden");
  if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      return;
    }
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 1) {
      await processFile(files[0]);
    } else {
      await sendMultipleFiles(files);
    }
  }
});

function renderPinnedMessage() {
  if (!pinnedBanner) return;

  const validPinned = pinnedMessageIds
    .map(id => messages.find(m => m.id === id))
    .filter(m => m && !isSenderBlocked(m.authorId));

  if (validPinned.length === 0) {
    pinnedBanner.classList.add('hidden');
    return;
  }

  if (currentPinnedIndex >= validPinned.length) {
    currentPinnedIndex = Math.max(0, validPinned.length - 1);
  }

  const currentMsg = validPinned[currentPinnedIndex];
  pinnedBanner.classList.remove('hidden');

  if (pinnedTag) {
    pinnedTag.textContent = validPinned.length > 1
      ? `Pinned Note (${currentPinnedIndex + 1}/${validPinned.length})`
      : "Pinned Note";
  }

  if (pinnedAuthor) {
    pinnedAuthor.textContent = currentMsg.authorName || "Guest";
  }
  if (pinnedSnippet) {
    pinnedSnippet.textContent = getMessageSnippet(currentMsg, 90);
  }

  if (prevPinnedBtn && nextPinnedBtn) {
    const showNav = validPinned.length > 1;
    prevPinnedBtn.classList.toggle('hidden', !showNav);
    nextPinnedBtn.classList.toggle('hidden', !showNav);
  }
}

if (pinnedJumpTrigger || pinnedBanner) {
  const triggerEl = pinnedJumpTrigger || pinnedBanner;
  triggerEl.addEventListener('click', (e) => {
    if (e.target.closest('#close-pinned') || e.target.closest('#prev-pinned') || e.target.closest('#next-pinned')) return;
    const validPinned = pinnedMessageIds
      .map(id => messages.find(m => m.id === id))
      .filter(Boolean);
    if (validPinned.length === 0) return;

    const currentMsg = validPinned[currentPinnedIndex];
    if (currentMsg) {
      const targetCard = document.querySelector(`.message-card[data-message-id="${currentMsg.id}"]`);
      if (targetCard) {
        targetCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetCard.classList.remove('pulse-highlight');
        void targetCard.offsetWidth;
        targetCard.classList.add('pulse-highlight');
        setTimeout(() => targetCard.classList.remove('pulse-highlight'), 2000);
      }
    }

    // If multiple pinned, clicking steps to the next one
    if (validPinned.length > 1) {
      currentPinnedIndex = (currentPinnedIndex + 1) % validPinned.length;
      renderPinnedMessage();
    }
  });
}

if (prevPinnedBtn) {
  prevPinnedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const validPinned = pinnedMessageIds.map(id => messages.find(m => m.id === id)).filter(Boolean);
    if (validPinned.length <= 1) return;
    currentPinnedIndex = (currentPinnedIndex - 1 + validPinned.length) % validPinned.length;
    renderPinnedMessage();
    const msg = validPinned[currentPinnedIndex];
    if (msg) {
      const card = document.querySelector(`.message-card[data-message-id="${msg.id}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.remove('pulse-highlight');
        void card.offsetWidth;
        card.classList.add('pulse-highlight');
        setTimeout(() => card.classList.remove('pulse-highlight'), 2000);
      }
    }
  });
}

if (nextPinnedBtn) {
  nextPinnedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const validPinned = pinnedMessageIds.map(id => messages.find(m => m.id === id)).filter(Boolean);
    if (validPinned.length <= 1) return;
    currentPinnedIndex = (currentPinnedIndex + 1) % validPinned.length;
    renderPinnedMessage();
    const msg = validPinned[currentPinnedIndex];
    if (msg) {
      const card = document.querySelector(`.message-card[data-message-id="${msg.id}"]`);
      if (card) {
        card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        card.classList.remove('pulse-highlight');
        void card.offsetWidth;
        card.classList.add('pulse-highlight');
        setTimeout(() => card.classList.remove('pulse-highlight'), 2000);
      }
    }
  });
}

if (closePinnedBtn) {
  closePinnedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const validPinned = pinnedMessageIds.map(id => messages.find(m => m.id === id)).filter(Boolean);
    if (validPinned.length === 0) return;
    const currentMsg = validPinned[currentPinnedIndex];
    if (currentMsg) {
      pinnedMessageIds = pinnedMessageIds.filter(id => id !== currentMsg.id);
      if (currentPinnedIndex >= pinnedMessageIds.length) {
        currentPinnedIndex = Math.max(0, pinnedMessageIds.length - 1);
      }
      send({ type: "unpin", id: currentMsg.id });
      showToast("Note unpinned.");
      renderMessages();
      renderPinnedMessage();
    }
  });
}

// Global click to close dropdowns
document.addEventListener('click', () => {
  if (boardMenu) boardMenu.classList.add('hidden');
  document.querySelectorAll('.msg-dropdown').forEach(d => d.classList.add('hidden'));
});

// Delegate click for code block wrap toggle buttons
document.addEventListener('click', (e) => {
  const wrapBtn = e.target.closest('.code-wrap-btn');
  if (!wrapBtn) return;
  const wrapper = wrapBtn.closest('.code-block-wrapper');
  if (wrapper) {
    const isWrapped = wrapper.classList.toggle('code-wrapped');
    wrapBtn.classList.toggle('active', isWrapped);
    wrapBtn.textContent = isWrapped ? 'Unwrap' : 'Wrap';
    wrapBtn.title = isWrapped ? 'Disable word wrap' : 'Toggle word wrap';
  }
});

// Delegate click for code block copy buttons
document.addEventListener('click', (e) => {
  const copyBtn = e.target.closest('.code-copy-btn');
  if (!copyBtn) return;
  const wrapper = copyBtn.closest('.code-block-wrapper');
  if (!wrapper) return;
  const codeId = wrapper.getAttribute('data-code-id');
  const stored = codeId && codeSnippetStore.get(codeId);
  const rawCode = (stored && stored.code) || wrapper.getAttribute('data-code');
  if (rawCode) {
    copyText(rawCode, copyBtn);
  } else {
    const codeEl = wrapper.querySelector('.code-container') || wrapper.querySelector('code');
    if (codeEl) copyText(codeEl.textContent, copyBtn);
  }
});

function loadNextCodeChunk(wrapper, container, chunkSize = 60) {
  const codeId = wrapper.getAttribute('data-code-id');
  if (!codeId) return;
  const stored = codeSnippetStore.get(codeId);
  if (!stored || stored._loading) return;

  const start = stored.renderedCount || 0;
  const end = Math.min(stored.lineCount, start + chunkSize);
  if (start >= end) {
    wrapper.removeAttribute('data-truncated');
    return;
  }

  stored._loading = true;
  try {
    const chunkCode = stored.rawLines.slice(start, end).join('\n');
    const chunkHtml = highlightAndBuildCodeLines(chunkCode, stored.lang, start);
    container.insertAdjacentHTML('beforeend', chunkHtml);
    stored.renderedCount = end;

    if (end >= stored.lineCount) {
      wrapper.removeAttribute('data-truncated');
    }
  } finally {
    stored._loading = false;
  }
}

// In-box scroll delegate for infinite smooth code rendering
document.addEventListener('scroll', (e) => {
  const container = e.target;
  if (!container || !container.classList || !container.classList.contains('code-container')) return;
  const wrapper = container.closest('.code-block-wrapper');
  if (!wrapper || wrapper.getAttribute('data-truncated') !== 'true') return;

  // Trigger when user scrolls within 140px of bottom of code box
  if (container.scrollTop + container.clientHeight >= container.scrollHeight - 140) {
    loadNextCodeChunk(wrapper, container);
  }
}, { capture: true, passive: true });

// Delegate click for code block expand/collapse buttons
document.addEventListener('click', (e) => {
  const expandBtn = e.target.closest('.code-expand-btn');
  if (!expandBtn) return;
  const wrapper = expandBtn.closest('.code-block-wrapper');
  if (!wrapper) return;

  // On-demand full rendering for smart-truncated large code blocks
  if (wrapper.getAttribute('data-truncated') === 'true') {
    const codeId = wrapper.getAttribute('data-code-id');
    const stored = codeId && codeSnippetStore.get(codeId);
    if (stored) {
      const container = wrapper.querySelector('.code-container');
      if (container && stored.renderedCount < stored.lineCount) {
        const remainingCode = stored.rawLines.slice(stored.renderedCount).join('\n');
        const remainingHtml = highlightAndBuildCodeLines(remainingCode, stored.lang, stored.renderedCount);
        container.insertAdjacentHTML('beforeend', remainingHtml);
        stored.renderedCount = stored.lineCount;
      }
      wrapper.removeAttribute('data-truncated');
    }
  }

  const isCollapsed = wrapper.classList.toggle('is-collapsed');
  const totalLines = wrapper.getAttribute('data-lines') || '';
  const lineStr = totalLines ? ` (${totalLines} lines)` : '';
  const iconSpan = expandBtn.querySelector('.code-expand-icon');
  const textSpan = expandBtn.querySelector('.code-expand-text');

  if (isCollapsed) {
    if (iconSpan) iconSpan.textContent = '▾';
    if (textSpan) textSpan.textContent = `Expand full code${lineStr}`;
    expandBtn.setAttribute('title', 'Expand full code');
    expandBtn.setAttribute('aria-label', 'Expand full code');
    try {
      wrapper.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (_) {}
  } else {
    if (iconSpan) iconSpan.textContent = '▴';
    if (textSpan) textSpan.textContent = 'Collapse code';
    expandBtn.setAttribute('title', 'Collapse code');
    expandBtn.setAttribute('aria-label', 'Collapse code');
  }
});

saveNameButton.addEventListener("click", () => {
  const name = nameInput.value.trim();
  if (!name) return;

  preferences.setItem("shareTextLiveName", name);
  if (send({ type: "setName", name })) {
    showToast("Display name saved.");
    if (saveNameButton.classList.contains("icon-action-btn")) {
      const originalColor = saveNameButton.style.color;
      saveNameButton.style.color = "#10b981";
      setTimeout(() => {
        saveNameButton.style.color = originalColor;
      }, 1200);
    }
  }
});

// Markdown Formatting Toolbar
const mdToolbar = document.getElementById('md-toolbar');
if (mdToolbar) {
  mdToolbar.addEventListener('mousedown', (e) => {
    // Prevent textarea blur and preserve selection when clicking toolbar buttons
    if (e.target.closest('.md-tool-btn')) {
      e.preventDefault();
    }
  });

  mdToolbar.addEventListener('click', (e) => {
    const btn = e.target.closest('.md-tool-btn');
    if (!btn) return;
    const action = btn.dataset.mdAction;

    if (action === 'image') {
      if (isUserMuted()) {
        const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
        showToast(`⛔ You are muted. Please wait ${remaining}s.`);
        return;
      }
      const imgInput = imageInput || document.getElementById('image-input') || fileInput;
      if (imgInput) imgInput.click();
      return;
    }
    if (action === 'file') {
      if (isUserMuted()) {
        const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
        showToast(`⛔ You are muted. Please wait ${remaining}s.`);
        return;
      }
      if (fileInput) fileInput.click();
      return;
    }

    const textarea = messageInput;
    if (!textarea) return;
    
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const text = textarea.value;
    const selected = text.substring(start, end);
    
    let before = '', after = '', insert = '';
    
    switch (action) {
      case 'bold':
        before = '**'; after = '**';
        insert = selected || 'bold text';
        break;
      case 'italic':
        before = '*'; after = '*';
        insert = selected || 'italic text';
        break;
      case 'code':
        before = '`'; after = '`';
        insert = selected || 'code';
        break;
      case 'codeblock':
        before = (start > 0 && text[start - 1] !== '\n' ? '\n```\n' : '```\n');
        after = '\n```\n';
        insert = selected || 'code here';
        break;
      case 'link':
        if (selected) {
          before = '['; after = '](url)';
          insert = selected;
        } else {
          before = '['; after = '](url)';
          insert = 'link text';
        }
        break;
      case 'heading':
        before = (start > 0 && text[start - 1] !== '\n' ? '\n### ' : '### ');
        insert = selected || 'Heading';
        break;
      case 'list':
        if (selected) {
          insert = selected.split('\n').map(line => `- ${line}`).join('\n');
        } else {
          before = (start > 0 && text[start - 1] !== '\n' ? '\n- ' : '- ');
          insert = 'list item';
        }
        break;
      default:
        return;
    }
    
    const newText = text.substring(0, start) + before + insert + after + text.substring(end);
    textarea.value = newText;
    
    // Set cursor position: select the inserted text for easy replacement
    const newCursorStart = start + before.length;
    const newCursorEnd = newCursorStart + insert.length;
    textarea.setSelectionRange(newCursorStart, newCursorEnd);
    textarea.focus();
    
    // Trigger input event for char count and auto-resize
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

// Keyboard shortcuts for markdown formatting
if (messageInput) {
  messageInput.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey) {
      let action = null;
      if (e.key === 'b' || e.key === 'B') action = 'bold';
      else if (e.key === 'i' || e.key === 'I') action = 'italic';
      else if (e.key === 'k' || e.key === 'K') action = 'link';
      
      if (action) {
        e.preventDefault();
        const btn = document.querySelector(`.md-tool-btn[data-md-action="${action}"]`);
        if (btn) btn.click();
      }
    }
  });
}

nameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    saveNameButton.click();
  }
});

copyLinkButton.addEventListener("click", async () => {
  copyText(roomLink.value, copyLinkButton);
});

// Native Web Share API for mobile
const webShareBtn = document.getElementById('web-share-btn');
if (webShareBtn && navigator.share) {
  webShareBtn.style.display = '';
  webShareBtn.addEventListener('click', async () => {
    if (isShareInProgress) return;
    isShareInProgress = true;
    const shareUrl = (roomLink && roomLink.value) ? roomLink.value : window.location.href;
    try {
      await navigator.share({
        title: 'Shareli - Secure Room',
        text: 'Join my secure sharing room on Shareli',
        url: shareUrl
      });
    } catch (err) {
      if (err.name !== 'AbortError' && err.name !== 'InvalidStateError') {
        copyText(shareUrl, webShareBtn);
      }
    } finally {
      setTimeout(() => { isShareInProgress = false; }, 350);
    }
  });
}

if (showQrBtn) {
  showQrBtn.addEventListener("click", () => {
    qrcodeContainer.innerHTML = "";
    if (!window.QRCode) { showToast('QR code unavailable. Use Copy link instead.'); return; }
    new QRCode(qrcodeContainer, {
      text: roomLink.value || window.location.href,
      width: 200,
      height: 200,
      colorDark : "#0d0d12",
      colorLight : "#ffffff",
      correctLevel : QRCode.CorrectLevel.M
    });
    qrModal.classList.remove("hidden");
  });
}

const closeQrModalX = document.querySelector("#close-qr-modal-x");
if (closeQrModal) {
  closeQrModal.addEventListener("click", () => {
    qrModal.classList.add("hidden");
    qrModal.setAttribute("aria-hidden", "true");
  });
}
if (closeQrModalX) {
  closeQrModalX.addEventListener("click", () => {
    qrModal.classList.add("hidden");
    qrModal.setAttribute("aria-hidden", "true");
  });
}
if (qrModal) {
  qrModal.addEventListener("click", (e) => {
    if (e.target === qrModal) {
      qrModal.classList.add("hidden");
      qrModal.setAttribute("aria-hidden", "true");
    }
  });
}

if (copyAllButton) {
  copyAllButton.addEventListener("click", () => {
    if (messages.length === 0) {
      showToast("No messages to copy.");
      return;
    }
    const text = messages
      .slice()
      .sort((first, second) => first.createdAt - second.createdAt)
      .map(formatMessageForCopy)
      .join("\n\n");

    copyText(text);
    if (boardMenu) boardMenu.classList.add('hidden');
  });
}

if (exportRoomButton) {
  exportRoomButton.addEventListener("click", () => {
    if (messages.length === 0) {
      showToast("No messages to export.");
      return;
    }
    const textContent = messages
      .slice()
      .sort((first, second) => first.createdAt - second.createdAt)
      .map(msg => {
        const body = formatMessageForCopy(msg) || getMessageSnippet(msg, 120);
        return `[${formatTime(msg.createdAt)}] ${msg.authorName || "Guest"}:\n${body}`;
      })
      .join("\n\n----------------------------------------\n\n");

    const blob = new Blob([textContent], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `shareli-${currentRoomId}-${new Date().toISOString().slice(0,10)}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    
    if (boardMenu) boardMenu.classList.add('hidden');
    showToast("Room exported to file.");
  });
}

if (exportRoomMdButton) {
  exportRoomMdButton.addEventListener('click', () => {
    if (messages.length === 0) {
      showToast("No messages to export.");
      return;
    }
    const header = `# Shareli Room Export\n**Room:** ${currentRoomId}\n**Date:** ${new Date().toLocaleString()}\n\n---\n\n`;
    const mdContent = header + messages
      .slice()
      .sort((first, second) => first.createdAt - second.createdAt)
      .map(msg => {
        const time = formatTime(msg.createdAt);
        const author = msg.authorName || 'Guest';
        const content = formatMessageForCopy(msg) || getMessageSnippet(msg, 120);
        return `### ${author} — ${time}\n\n${content}`;
      })
      .join('\n\n---\n\n');

    const blob = new Blob([mdContent], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `shareli-${currentRoomId}-${new Date().toISOString().slice(0,10)}.md`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    if (boardMenu) boardMenu.classList.add('hidden');
    showToast('Room exported as Markdown.');
  });
}

// Password toggle eye icon
if (pwToggle && pwInput) {
  pwToggle.addEventListener("click", () => {
    const isHidden = pwInput.type === "password";
    pwInput.type = isHidden ? "text" : "password";
    if (pwEyeIcon) {
      pwEyeIcon.innerHTML = isHidden
        ? `<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>`
        : `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>` ;
    }
  });
}

// Prevent default submit on password modal form without inline HTML handler (CSP compliant)
const pwForm = document.getElementById("pw-form");
if (pwForm) {
  pwForm.addEventListener("submit", (e) => e.preventDefault());
}

// --- First-visit hint badge for "New private" button ---
(function initHintBadge() {
  if (!newRoomButton) return;
  const HINT_KEY = "shareli_hint_seen";
  if (preferences.getItem(HINT_KEY)) return; // returning user — skip

  // Show pulsing badge on first visit
  newRoomButton.classList.add("hint-badge");

  // Remove badge function
  function dismissHint() {
    newRoomButton.classList.add("hint-hidden");
    setTimeout(() => newRoomButton.classList.remove("hint-badge", "hint-hidden"), 400);
    preferences.setItem(HINT_KEY, "1");
  }

  // Dismiss when user clicks the button
  newRoomButton.addEventListener("click", dismissHint, { once: true });

  // Auto-dismiss after 30 seconds
  setTimeout(dismissHint, 30000);
})();

newRoomButton.addEventListener("click", () => {
  if (!window.crypto || !window.crypto.subtle) {
    showToast("⚠️ Private rooms require HTTPS or localhost for encryption.");
    return;
  }

  if (!pwModal) {
    // Fallback if modal not found
    saveDraft();
    const roomId = generateRoomId();
    currentRoomId = roomId;
    preferences.setItem(`shareli_admin_token_${roomId}`, generateSecureToken());
    updateRoomUi();
    copyText(roomLink.value, newRoomButton);
    switchRoom(roomId);
    return;
  }

  // Show the password modal
  pwInput.value = "";
  pwInput.type = "password";
  if (pwEyeIcon) pwEyeIcon.innerHTML = `<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>`;
  if (pwCancel) pwCancel.style.display = "";
  pwModal.classList.remove("hidden");
  pwModal.setAttribute("aria-hidden", "false");
  setTimeout(() => pwInput.focus(), 50);

  let creatingRoom = false;
  let creationCancelled = false;
  const createRoom = async () => {
    if (creatingRoom) return;
    creatingRoom = true;
    pwConfirm.disabled = true;
    try {
      const roomBeforeCreation = currentRoomId;
      let nextKey, nextAuthHash, nextHash;
      const password = pwInput.value.trim();
      saveDraft();
      stopAudioPlayer();
      const roomId = generateRoomId();


      if (password) {
        // Derive AES key + hardened server authHash from a single PBKDF2 run
        const creds = await derivePasswordCredentials(password, roomId);
        nextKey = creds.cryptoKey;
        nextAuthHash = creds.authHash;
        // Store pwd=1 in the hash so visitors know to prompt for password
        // We do NOT embed the raw key in the URL — only the password flag
        const hashParams = new URLSearchParams();
        hashParams.set('pwd', '1');
        nextHash = hashParams.toString();
      } else {
        // No password — generate a random key and embed it in the hash (existing behaviour)
        const key = await window.crypto.subtle.generateKey(
          { name: "AES-GCM", length: 256 },
          true,
          ["encrypt", "decrypt"]
        );
        const exported = await window.crypto.subtle.exportKey("raw", key);
        const keyBase64 = btoa(String.fromCharCode(...new Uint8Array(exported)));
        nextKey = key;
        nextAuthHash = await computeAuthHash(keyBase64, roomId);
        const hashParams = new URLSearchParams();
        hashParams.set('key', keyBase64);
        nextHash = hashParams.toString();
      }

      if (creationCancelled || roomBeforeCreation !== currentRoomId) return;
      preferences.setItem(`shareli_admin_token_${roomId}`, generateSecureToken());
      history.replaceState({}, '', window.location.pathname + `?room=${encodeURIComponent(roomId)}#${nextHash}`);
      closeModal();

      clearTimeout(typingTimer);
      clearTimeout(draftSaveTimer);
      // switchRoom resets state and calls connect(), but we already have the crypto key set
      // so we pass skipCrypto via a temporary flag to avoid re-running setupCryptoKey
      const prevKey = nextKey;

      // Reset state manually then call connect directly to avoid key overwrite
      clearReconnectTimer();
      currentRoomId = normalizeRoomId(roomId);
      roomSwitchInProgress = true;
      messages = [];
      typingDrafts = [];
      clearAllPendingMessages();
      lastTypingSentText = "";
      reportedSeenIds.clear();
      pendingSeenBatch.clear();
      pinnedMessageIds = [];
      currentPinnedIndex = 0;
      setReplyingTo(null);
      clearAttachment();
      messageInput.value = "";
      messageInput.style.height = "auto";
      charCount.textContent = "0/50000";
      renderMessages();
      renderPinnedMessage();
      renderTypingDrafts();
      renderPeople([], 0);
      updateOwnLivePreview();

      disconnect();

      // Restore key (switchRoom->connect would overwrite it)
      roomCryptoKey = prevKey;
      currentRoomAuthHash = nextAuthHash;
      connect({ skipCrypto: true });

      if (sidebar) sidebar.classList.remove('open');
      if (sidebarOverlay) {
        sidebarOverlay.classList.remove('active');
        sidebarOverlay.classList.add('hidden');
      }
      showToast(password ? "🔐 Password-protected room created!" : "Private room is ready to share.");
    } catch (error) {
      showToast(error.message || 'Could not create room. Please try again.');
    } finally {
      creatingRoom = false;
      pwConfirm.disabled = false;
    }
  };

  const closeModal = () => {
    pwInput.value = "";
    pwModal.classList.add("hidden");
    pwModal.setAttribute("aria-hidden", "true");
    pwConfirm.removeEventListener("click", onConfirm);
    pwCancel.removeEventListener("click", onCancel);
    if (pwModalX) pwModalX.removeEventListener("click", onCancel);
    pwInput.removeEventListener("keydown", onKeydown);
    document.removeEventListener("keydown", onDocKeydown);
    pwModal.removeEventListener("click", onOverlayClick);
  };

  const onConfirm = () => createRoom();
  const onCancel = () => { creationCancelled = true; closeModal(); };
  const onKeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      createRoom();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onCancel();
    }
  };
  const onDocKeydown = (e) => {
    if (e.key === "Escape") onCancel();
  };
  const onOverlayClick = (e) => {
    if (e.target === pwModal) onCancel();
  };

  pwConfirm.addEventListener("click", onConfirm);
  pwCancel.addEventListener("click", onCancel);
  if (pwModalX) pwModalX.addEventListener("click", onCancel);
  pwInput.addEventListener("keydown", onKeydown);
  document.addEventListener("keydown", onDocKeydown);
  pwModal.addEventListener("click", onOverlayClick);
});

defaultRoomButton.addEventListener("click", () => {
  switchRoom("public");
  if (sidebar) sidebar.classList.remove('open');
  if (sidebarOverlay) {
    sidebarOverlay.classList.remove('active');
    sidebarOverlay.classList.add('hidden');
  }
});

const timerDialog = document.querySelector("#timer-dialog");
const timerForm = document.querySelector("#timer-form");
const timerFields = [...timerForm.querySelectorAll("input")];
const timerError = document.querySelector("#timer-error");
let selectedLifetime = expirySelect.value;

function timerParts(ms) {
  const seconds = ms / 1000;
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
}

function chooseLifetime(ms, remember = true) {
  if (ms !== 0 && (!Number.isInteger(ms) || ms < 10000 || ms > 21600000 || ms % 1000)) return;
  expirySelect.querySelector("[data-duration]")?.remove();
  selectedLifetime = String(ms);
  if (![...expirySelect.options].some(option => option.value === selectedLifetime)) {
    const label = timerParts(ms).map((n, i) => n ? n + "hms"[i] : "").join("");
    const option = new Option(label, selectedLifetime);
    option.dataset.duration = label;
    expirySelect.add(option, expirySelect.lastElementChild);
  }
  expirySelect.value = selectedLifetime;
  if (remember) {
    preferences.setItem("share-text-live:expiry", selectedLifetime);
    showToast("Message lifetime updated.");
  }
}

expirySelect.addEventListener("change", () => {
  if (expirySelect.value !== "custom") return chooseLifetime(Number(expirySelect.value));
  expirySelect.value = selectedLifetime;
  const parts = timerParts(Number(selectedLifetime) || 21600000);
  timerFields.forEach((field, i) => { field.value = String(parts[i]).padStart(2, "0"); });
  timerError.textContent = "";
  timerDialog.showModal();
});
document.querySelector("#timer-cancel").addEventListener("click", () => timerDialog.close());
for (const field of timerFields) {
  field.addEventListener("focus", () => field.select());
  field.addEventListener("input", () => { timerError.textContent = ""; });
}
timerForm.addEventListener("submit", event => {
  event.preventDefault();
  const [hours, minutes, seconds] = timerFields.map(field => field.valueAsNumber);
  const duration = hours * 3600 + minutes * 60 + seconds;
  if (duration < 10 || duration > 21600) {
    timerError.textContent = "Choose at least 10 seconds and no more than 6 hours.";
    return;
  }
  chooseLifetime(duration * 1000);
  timerDialog.close();
});

window.addEventListener("popstate", () => {
  const nextRoomId = getRoomIdFromUrl();
  if (nextRoomId !== currentRoomId) {
    switchRoom(nextRoomId, { pushState: false });
  }
});

nameInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    saveNameButton.click();
  }
});

messageInput.addEventListener("input", () => {
  const len = messageInput.value.length;
  charCount.textContent = `${len}/50000`;
  updateSendState();

  // Fast-path for large paste / long code (> 250 chars):
  // When pasting code or large text, it will guaranteed exceed 120px max height.
  // Bypassing `style.height = 'auto'` and `scrollHeight` eliminates the massive
  // synchronous text-reflow layout computation of thousands of lines on mobile phones!
  const maxHeight = 120;
  if (len > 250) {
    if (messageInput.style.height !== '120px') {
      messageInput.style.height = '120px';
    }
    if (messageInput.style.overflowY !== 'auto') {
      messageInput.style.overflowY = 'auto';
    }
  } else {
    messageInput.style.height = 'auto';
    const targetHeight = Math.min(messageInput.scrollHeight, maxHeight);
    messageInput.style.height = (targetHeight > 0 ? targetHeight : 40) + 'px';
    messageInput.style.overflowY = messageInput.scrollHeight > maxHeight ? 'auto' : 'hidden';
  }

  saveDraftSoon();
  sendTypingSoon();
});

messageInput.addEventListener("keydown", (event) => {
  if (event.isComposing || event.keyCode === 229 || event.key !== "Enter") return;
  if (matchMedia("(pointer: coarse)").matches || navigator.userAgentData?.mobile ||
      (navigator.maxTouchPoints > 0 && /Android|iPhone|iPad|iPod|Macintosh/i.test(navigator.userAgent))) return;
  if (!event.shiftKey && !shareButton.disabled) {
    event.preventDefault();
    messageForm.requestSubmit();
  }
});

window.addEventListener("beforeunload", saveDraft);

let composerSending = false;
messageForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (composerSending) return;
  composerSending = true;
  const sendRoom = currentRoomId;
  try {

  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    showToast(`⛔ You are muted. Please wait ${remaining}s.`);
    return;
  }

  // If voice recording is in progress, tapping Send immediately stops and sends the voice note!
  if (voiceRecMode === "recording") {
    stopVoiceRecording();
    return;
  }

  const text = messageInput.value.trim();
  if (!text && !currentAttachment) return;

  let payloadData = text;
  const snapshotAttachment = currentAttachment; // snapshot before clearing

  if (currentAttachment || text.startsWith('{"__v":1')) {
    payloadData = JSON.stringify({
      __v: 1,
      text: text,
      file: currentAttachment
    });
  }

  // Show upload progress for file attachments
  if (snapshotAttachment) {
    const approxBytes = snapshotAttachment.size || Math.round(snapshotAttachment.data.length * 0.75);
    uploadProgress.show(snapshotAttachment.name, approxBytes, "Encrypting with AES-GCM (Zero-Knowledge)...");
    shareButton.innerHTML = SPINNER_SVG;
    shareButton.disabled = true;
    messageInput.disabled = true;
    
    // Yield to browser to paint before heavy crypto processing
    await new Promise(r => setTimeout(r, 15));
  }

  // Encrypt and send (pipeline R2 ticket request while WebCrypto encrypts file bytes)
  const earlyTicketPromise = snapshotAttachment ? startEarlyUploadTicket(payloadData, sendRoom) : null;
  const encrypted = await encryptTextWithBytes(payloadData);
  const encryptedText = encrypted.text;
  if (sendRoom !== currentRoomId) throw new Error('Room changed. Please send from the intended room.');
  if (snapshotAttachment) {
    uploadProgress.update(45, "Sending over secure connection...");
  }

  const expiresInMs = Number(expirySelect.value);
  const now = Date.now();
  const pendingId = "temp-" + now + "-" + generateSecureToken().slice(0, 12);
  const replyToId = replyingToMessage ? replyingToMessage.id : null;

  const payload = {
    type: "create",
    text: encryptedText,
    attachmentMeta: snapshotAttachment ? await encryptAttachmentSummary(payloadData) : null,
    isFile: Boolean(snapshotAttachment),
    clientMsgId: pendingId,
    expiresInMs
  };
  if (replyToId) {
    payload.replyTo = replyToId;
  }

  // Wait for connection if recovering from sleep/background
  const connected = await waitForConnection(6000);
  if (sendRoom !== currentRoomId) throw new Error('Room changed before sending.');
  if (!connected || !await sendCreate(payload, sendRoom, { rawBytes: encrypted.rawBytes, ticketPromise: earlyTicketPromise })) {
    if (snapshotAttachment) uploadProgress.hide();
    showToast("⚠️ Waiting for the live connection before sharing.");
    resetSendButtonState();
    return;
  }

  // ✅ Send succeeded — register optimistic message BEFORE awaiting buffer drainage
  const tempMessage = {
    id: pendingId,
    text: payloadData,           // raw unencrypted (rendered locally only)
    isFile: Boolean(snapshotAttachment),
    expiresInMs,
    authorId: clientId,
    authorName: nameInput.value || preferences.getItem("shareTextLiveName") || "You",
    authorColor: myColor,        // use real color synced from server
    replyTo: replyToId,
    createdAt: now,
    updatedAt: now,
    expiresAt: null, // Don't start timer until server confirms
    isPending: true
  };
  registerPendingMessage(tempMessage, getPendingTimeoutMs(Boolean(snapshotAttachment), encryptedText.length));
  messages.push(tempMessage);
  renderMessages();

  // Track network upload progress for attachments before resetting composer controls
  if (snapshotAttachment) {
    if (socket && typeof socket.bufferedAmount === "number" && socket.bufferedAmount > 0) {
      const startBuffered = socket.bufferedAmount;
      const maxWait = Date.now() + 120000;
      await new Promise((resolve) => {
        const checkInterval = setInterval(() => {
          const currentBuffered = socket ? socket.bufferedAmount : 0;
          const sent = startBuffered - currentBuffered;
          const networkP = 45 + (sent / startBuffered) * 50;
          uploadProgress.update(networkP, `Uploading: ${Math.round(networkP)}%`);
          if (currentBuffered <= 0 || !socket || socket.readyState !== WebSocket.OPEN || Date.now() > maxWait) {
            clearInterval(checkInterval);
            resolve();
          }
        }, 50);
      });
    }
    uploadProgress.update(95, 'Waiting for confirmation...');
    const accepted = await tempMessage._delivery;
    if (sendRoom !== currentRoomId) return;
    if (accepted) uploadProgress.complete("Sent!");
    else { uploadProgress.hide(); showToast('Delivery not confirmed. Use Retry on the message.'); }
  }

  // Reset UI after upload completes so spinner and disabled state stay consistent
  messageInput.value = "";
  messageInput.style.height = "auto";
  charCount.textContent = "0/50000";
  clearAttachment();
  setReplyingTo(null);
  updateOwnLivePreview();
  saveDraft();
  updateSendState();
  // The create transaction clears drafts. Don't enqueue another database
  // write and broadcast ahead of the next send when previews are disabled.
  clearTimeout(typingTimer);
  if (typingPreviewEnabled()) send({ type: "typing", text: "" });

  resetSendButtonState();
  if (!isUserMuted()) {
    messageInput.focus();
  }
  setTimeout(scrollToBottom, 50);
  } catch (error) {
    uploadProgress.hide();
    showToast(error.message || 'Could not send. Your draft has been kept.');
  } finally {
    composerSending = false;
    resetSendButtonState();
  }
});

if (clearRoomButton) {
  clearRoomButton.addEventListener("click", () => {
    if (messages.length === 0) return;

    if (!window.confirm("Clear every message in this room for everyone connected?")) return;

    if (send({ type: "clear" })) {
      showToast("The room has been cleared.");
      if (boardMenu) boardMenu.classList.add('hidden');
    }
  });
}

const savedExpiry = preferences.getItem("share-text-live:expiry");
if (savedExpiry) chooseLifetime(Number(savedExpiry), false);

// ============================================
// VOICE NOTES
// ============================================
const voiceNoteBtn = document.getElementById("voice-note-btn");
const voiceRecBanner = document.getElementById("voice-recording-banner");
const voiceRecTimer = document.getElementById("voice-rec-timer");
const voiceRecCancel = document.getElementById("voice-rec-cancel");
const voiceRecSend = document.getElementById("voice-rec-send");

let voiceRecorder = null;
let voiceRecChunks = [];
let voiceRecStream = null;
let voiceRecStartTime = 0;
let voiceRecTimerInterval = null;
let voiceRecCancelled = false;

function formatRecTime(ms) {
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, "0")}`;
}

function updateRecTimer() {
  if (voiceRecStartTime) {
    voiceRecTimer.textContent = formatRecTime(Date.now() - voiceRecStartTime);
  }
}

async function startVoiceRecording() {
  const recordingRoom = currentRoomId;
  if (isUserMuted()) {
    const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
    showToast(`⛔ You are muted. Please wait ${remaining}s.`);
    return;
  }
  if (voiceRecMode === "recording") return;

  voiceRecCancelled = false;
  try {
    voiceRecStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    showToast("🎙️ Microphone access denied. Please allow mic access in browser settings.");
    return;
  }

  // If user cancelled while waiting for microphone permission, release tracks immediately
  if (voiceRecCancelled || recordingRoom !== currentRoomId) {
    if (voiceRecStream) {
      voiceRecStream.getTracks().forEach(t => t.stop());
      voiceRecStream = null;
    }
    voiceRecCancelled = false;
    return;
  }

  voiceRecChunks = [];
  const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : MediaRecorder.isTypeSupported("audio/webm")
      ? "audio/webm"
      : MediaRecorder.isTypeSupported("audio/mp4")
        ? "audio/mp4"
        : "";

  try {
    voiceRecorder = mimeType
      ? new MediaRecorder(voiceRecStream, { mimeType })
      : new MediaRecorder(voiceRecStream);
  } catch (err) {
    if (voiceRecStream) {
      voiceRecStream.getTracks().forEach(t => t.stop());
      voiceRecStream = null;
    }
    showToast("🎙️ Audio recording is not supported in this browser.");
    return;
  }

  voiceRecorder.addEventListener("dataavailable", (e) => {
    if (!voiceRecCancelled && e.data.size > 0) voiceRecChunks.push(e.data);
  });

  voiceRecorder.addEventListener("stop", async () => {
    // Stop all mic tracks
    if (voiceRecStream) {
      voiceRecStream.getTracks().forEach(t => t.stop());
      voiceRecStream = null;
    }

    // Clear timer
    clearInterval(voiceRecTimerInterval);
    voiceRecTimerInterval = null;

    // Hide banner & restore composer state
    voiceRecBanner.classList.add("hidden");
    voiceNoteBtn.classList.remove("is-recording");
    voiceNoteBtn.title = "Tap to record voice note";
    voiceRecMode = "idle";
    messageInput.disabled = false;
    messageInput.placeholder = "Type a message...";

    // If cancelled, discard everything
    if (voiceRecCancelled) {
      voiceRecChunks = [];
      voiceRecCancelled = false;
      resetSendButtonState();
      return;
    }

    if (voiceRecChunks.length === 0) return;

    if (isUserMuted()) {
      const remaining = Math.ceil((window._mutedUntil - Date.now()) / 1000);
      showToast(`⛔ You are muted. Please wait ${remaining}s.`);
      voiceRecChunks = [];
      return;
    }

    const blob = new Blob(voiceRecChunks, { type: voiceRecorder.mimeType });
    voiceRecChunks = [];

    // Check minimum duration (< 0.5s is probably accidental)
    const durationMs = Date.now() - voiceRecStartTime;
    if (durationMs < 500) {
      showToast("Recording too short. Hold longer to record.");
      return;
    }

    // Check file size (3MB limit like other attachments)
    if (blob.size > 3 * 1024 * 1024) {
      showToast("Voice note too long! Maximum 3MB. Try a shorter recording.");
      return;
    }

    // Convert to data URL
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });

    if (recordingRoom !== currentRoomId) { showToast('Recording cancelled because the room changed.'); return; }

    // Determine file extension
    const ext = voiceRecorder.mimeType.includes("webm") ? "webm" : "m4a";
    const durationSec = Math.round(durationMs / 1000);

    // Package as file attachment (reuse existing protocol)
    const payloadData = JSON.stringify({
      __v: 1,
      text: `🎙️ Voice Note (${formatRecTime(durationMs)})`,
      file: {
        name: `voice-note-${Date.now()}.${ext}`,
        type: voiceRecorder.mimeType,
        data: dataUrl
      }
    });

    // Show sending state
    shareButton.innerHTML = SPINNER_SVG;
    shareButton.disabled = true;
    await new Promise(r => setTimeout(r, 15));

    // Encrypt and send
    const earlyTicketPromise = startEarlyUploadTicket(payloadData, recordingRoom);
    let encrypted;
    try { encrypted = await encryptTextWithBytes(payloadData); }
    catch (error) { showToast(error.message); resetSendButtonState(); return; }
    const encryptedText = encrypted.text;
    const expiresInMs = Number(expirySelect.value);
    const now = Date.now();
    const pendingId = "temp-voice-" + now + "-" + generateSecureToken().slice(0, 12);
    const payload = {
      type: "create",
      text: encryptedText,
      attachmentMeta: await encryptAttachmentSummary(payloadData),
      isFile: true,
      clientMsgId: pendingId,
      expiresInMs
    };

    const connected = await waitForConnection(6000);
    if (!connected || recordingRoom !== currentRoomId || !await sendCreate(payload, recordingRoom, { rawBytes: encrypted.rawBytes, ticketPromise: earlyTicketPromise }).catch(error => { showToast(error.message); return false; })) {
      showToast("Voice note was not sent. Check your room and connection.");
      resetSendButtonState();
      return;
    }

    // Optimistic message
    const tempMessage = {
      id: pendingId,
      text: payloadData,
      isFile: true,
      expiresInMs,
      authorId: clientId,
      authorName: nameInput.value || preferences.getItem("shareTextLiveName") || "You",
      authorColor: myColor,
      replyTo: null,
      createdAt: now,
      updatedAt: now,
      expiresAt: null,
      isPending: true
    };
    registerPendingMessage(tempMessage, getPendingTimeoutMs(true, encryptedText.length));
    messages.push(tempMessage);
    renderMessages();

    resetSendButtonState();
    tempMessage._delivery.then(accepted => showToast(accepted ? '🎙️ Voice note sent!' : 'Voice note not confirmed. Use Retry on the message.'));
    setTimeout(scrollToBottom, 50);
  });

  // Start recording
  voiceRecorder.start();
  voiceRecStartTime = Date.now();
  voiceRecMode = "recording";

  // Show UI
  voiceNoteBtn.classList.add("is-recording");
  voiceNoteBtn.title = "Finish & send voice note";
  voiceRecBanner.classList.remove("hidden");
  voiceRecTimer.textContent = "0:00";
  voiceRecTimerInterval = setInterval(updateRecTimer, 200);

  // Activate Send Button & provide composer prompt
  messageInput.disabled = true;
  messageInput.placeholder = "🎙️ Recording audio... Tap Send to share";
  updateSendState();
}

function stopVoiceRecording() {
  if (voiceRecorder && voiceRecorder.state === "recording") {
    voiceRecorder.stop();
  }
}

function cancelVoiceRecording() {
  voiceRecCancelled = true;
  voiceRecChunks = [];
  if (voiceRecorder && voiceRecorder.state === "recording") {
    voiceRecorder.stop();
  }
  if (voiceRecStream) {
    voiceRecStream.getTracks().forEach(t => t.stop());
    voiceRecStream = null;
  }
  clearInterval(voiceRecTimerInterval);
  voiceRecTimerInterval = null;
  voiceRecBanner.classList.add("hidden");
  voiceNoteBtn.classList.remove("is-recording");
  voiceNoteBtn.title = "Tap to record voice note";
  voiceRecMode = "idle";
  messageInput.disabled = false;
  messageInput.placeholder = "Type a message...";
  resetSendButtonState();
  showToast("Recording cancelled.");
}

if (voiceNoteBtn) {
  // Tap-to-record / tap-to-stop mode (works for both desktop and mobile)
  voiceNoteBtn.addEventListener("click", (e) => {
    e.preventDefault();
    if (voiceRecMode === "idle") {
      startVoiceRecording();
    } else if (voiceRecMode === "recording") {
      stopVoiceRecording();
    }
  });
}

if (voiceRecCancel) {
  voiceRecCancel.addEventListener("click", (e) => {
    e.preventDefault();
    cancelVoiceRecording();
  });
}

if (voiceRecSend) {
  voiceRecSend.addEventListener("click", (e) => {
    e.preventDefault();
    if (voiceRecMode === "recording") {
      stopVoiceRecording();
    }
  });
}

// ═══════════════════════════════════════════════
//  THEME TOGGLE (Dark / Light Mode)
// ═══════════════════════════════════════════════
(function initTheme() {
  const saved = preferences.getItem("shareli-theme");
  if (saved === "light") {
    document.documentElement.setAttribute("data-theme", "light");
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", "#f5f5f7");
  }
  updateThemeLabel();
})();

function updateThemeLabel() {
  const label = document.getElementById("theme-label");
  if (!label) return;
  const isLight = document.documentElement.getAttribute("data-theme") === "light";
  label.textContent = isLight ? "Switch to dark mode" : "Switch to light mode";
}

const themeToggles = document.querySelectorAll(".theme-toggle");

if (themeToggles.length > 0) {
  themeToggles.forEach(toggle => {
    toggle.addEventListener("click", (e) => {
      e.stopPropagation();
      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      const newTheme = isLight ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", newTheme);
      preferences.setItem("shareli-theme", newTheme);
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute("content", newTheme === "light" ? "#f5f5f7" : "#0d0d12");
      updateThemeLabel();
    });
  });
}

// ═══════════════════════════════════════════════
//  BROWSER NOTIFICATIONS (Privacy-Safe)
// ═══════════════════════════════════════════════
// ── Notification Preferences ──
const NOTIF_PREFS_KEY = "shareli-notif-prefs";
const defaultNotifPrefs = { enabled: false, publicRooms: true, privateRooms: true, vibrate: true, sound: true, mutedRooms: [] };

function loadNotifPrefs() {
  try {
    const saved = JSON.parse(preferences.getItem(NOTIF_PREFS_KEY));
    return { ...defaultNotifPrefs, ...saved };
  } catch { return { ...defaultNotifPrefs }; }
}
function saveNotifPrefs(prefs) {
  preferences.setItem(NOTIF_PREFS_KEY, JSON.stringify(prefs));
}

let notifPrefs = loadNotifPrefs();
// Backward compat: migrate old single boolean
if (preferences.getItem("shareli-notif") === "true" && !preferences.getItem(NOTIF_PREFS_KEY)) {
  notifPrefs.enabled = true;
  saveNotifPrefs(notifPrefs);
}
let notificationsEnabled = notifPrefs.enabled; // keep for backward compat with showBrowserNotification guard

function isNotificationApiSupported() {
  return typeof window !== "undefined" && typeof window.Notification !== "undefined";
}

function isIosDevice() {
  if (typeof navigator === "undefined") return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function updateNotifUI() {
  if (!notifToggle) return;
  const notifLabel = document.getElementById("notif-label");
  const isGranted = isNotificationApiSupported() && Notification.permission === "granted";
  if (notifPrefs.enabled && isGranted) {
    notifToggle.classList.add("notif-active");
    if (notifLabel) notifLabel.textContent = "Notification settings";
  } else {
    notifToggle.classList.remove("notif-active");
    if (notifLabel) notifLabel.textContent = "Notification settings";
  }
  // Update per-room mute button
  const muteBtn = document.getElementById("mute-room-btn");
  const muteLabel = document.getElementById("mute-room-label");
  if (muteBtn && muteLabel) {
    const isMuted = notifPrefs.mutedRooms.includes(currentRoomId);
    muteLabel.textContent = isMuted ? "Unmute this room" : "Mute this room";
  }
}
updateNotifUI();

// Notification Settings Modal Logic
const notifSettingsModal = document.getElementById("notif-settings-modal");
const notifPublicToggle = document.getElementById("notif-public");
const notifPrivateToggle = document.getElementById("notif-private");
const notifVibrateToggle = document.getElementById("notif-vibrate");
const notifSoundToggle = document.getElementById("notif-sound");
const notifSettingsClose = document.getElementById("notif-settings-close");

function openNotifSettings() {
  if (!notifSettingsModal) return;
  // Sync UI with stored prefs
  if (notifPublicToggle) notifPublicToggle.checked = notifPrefs.publicRooms;
  if (notifPrivateToggle) notifPrivateToggle.checked = notifPrefs.privateRooms;
  if (notifVibrateToggle) notifVibrateToggle.checked = notifPrefs.vibrate;
  if (notifSoundToggle) notifSoundToggle.checked = notifPrefs.sound;
  notifSettingsModal.classList.remove("hidden");
  notifSettingsModal.setAttribute("aria-hidden", "false");
}

function closeNotifSettings() {
  if (!notifSettingsModal) return;
  // Save on close
  notifPrefs.publicRooms = notifPublicToggle ? notifPublicToggle.checked : true;
  notifPrefs.privateRooms = notifPrivateToggle ? notifPrivateToggle.checked : true;
  notifPrefs.vibrate = notifVibrateToggle ? notifVibrateToggle.checked : true;
  notifPrefs.sound = notifSoundToggle ? notifSoundToggle.checked : true;
  saveNotifPrefs(notifPrefs);
  notificationsEnabled = notifPrefs.enabled; // sync
  notifSettingsModal.classList.add("hidden");
  notifSettingsModal.setAttribute("aria-hidden", "true");
  updateNotifUI();
}

const notifModalX = document.getElementById("notif-modal-x");
if (notifSettingsClose) notifSettingsClose.addEventListener("click", closeNotifSettings);
if (notifModalX) notifModalX.addEventListener("click", closeNotifSettings);
if (notifSettingsModal) {
  notifSettingsModal.addEventListener("click", (e) => {
    if (e.target === notifSettingsModal) closeNotifSettings();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !notifSettingsModal.classList.contains("hidden")) closeNotifSettings();
  });
}

// Live feedback previews for sound and haptics
if (notifSoundToggle) {
  notifSoundToggle.addEventListener("change", () => {
    if (notifSoundToggle.checked) {
      playNotificationSound();
    }
  });
}
if (notifVibrateToggle) {
  notifVibrateToggle.addEventListener("change", () => {
    if (notifVibrateToggle.checked && "vibrate" in navigator) {
      try { navigator.vibrate(50); } catch (_) {}
    }
  });
}

// Notif toggle now opens settings modal (and requests permission if first time)
if (notifToggle) {
  notifToggle.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!isNotificationApiSupported()) {
      showToast(
        isIosDevice()
          ? "On iPhone/iPad, tap Share → Add to Home Screen first to enable notifications."
          : "Your browser doesn't support notifications",
        4500
      );
      return;
    }
    if (Notification.permission === "denied") {
      notifPrefs.enabled = false;
      notificationsEnabled = false;
      saveNotifPrefs(notifPrefs);
      updateNotifUI();
      showToast("Notifications are blocked in your browser/phone settings. Please allow notifications for Shareli.", 4500);
      return;
    }
    // Request permission if not granted yet
    if (Notification.permission === "default") {
      const permission = await Notification.requestPermission();
      if (permission === "granted") {
        notifPrefs.enabled = true;
        saveNotifPrefs(notifPrefs);
        notificationsEnabled = true;
        showToast("Notifications enabled!");
      } else {
        notifPrefs.enabled = false;
        notificationsEnabled = false;
        saveNotifPrefs(notifPrefs);
        updateNotifUI();
        showToast("Notification permission denied");
        return;
      }
    } else if (Notification.permission === "granted" && !notifPrefs.enabled) {
      notifPrefs.enabled = true;
      saveNotifPrefs(notifPrefs);
      notificationsEnabled = true;
    }
    updateNotifUI();
    // Close dropdown before opening modal
    const boardMenu = document.getElementById("board-menu");
    if (boardMenu) boardMenu.classList.add("hidden");
    openNotifSettings();
  });
}

// Per-room mute button
const muteRoomBtn = document.getElementById("mute-room-btn");
if (muteRoomBtn) {
  muteRoomBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const idx = notifPrefs.mutedRooms.indexOf(currentRoomId);
    if (idx === -1) {
      notifPrefs.mutedRooms.push(currentRoomId);
      showToast("🔇 Room muted");
    } else {
      notifPrefs.mutedRooms.splice(idx, 1);
      showToast("🔔 Room unmuted");
    }
    saveNotifPrefs(notifPrefs);
    updateNotifUI();
    // Close dropdown
    const boardMenu = document.getElementById("board-menu");
    if (boardMenu) boardMenu.classList.add("hidden");
  });
}

let notifAudioCtx = null;

// Play synthetic beep sound for notification (reuses shared AudioContext to avoid hardware limit)
function playNotificationSound() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (typeof AudioCtx === "undefined") return;
  try {
    if (!notifAudioCtx || notifAudioCtx.state === "closed") {
      notifAudioCtx = new AudioCtx();
    }
    if (notifAudioCtx.state === "suspended") {
      notifAudioCtx.resume().catch(() => {});
    }
    const ctx = notifAudioCtx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.setValueAtTime(600, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(800, ctx.currentTime + 0.1);
    gain.gain.setValueAtTime(0, ctx.currentTime);
    gain.gain.linearRampToValueAtTime(0.5, ctx.currentTime + 0.05);
    gain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.15);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.2);
  } catch (e) {
    // Ignore audio errors
  }
}

// Privacy-safe: NEVER show message content in notifications.
// This protects E2E encryption in public, private, and password-protected rooms.
// Uses ServiceWorker notification API which works on both desktop AND mobile.
async function showBrowserNotification(message) {
  if (!notifPrefs.enabled) return;
  if (message.authorId === clientId || isSenderBlocked(message.authorId)) return;

  // Per-room mute check
  if (notifPrefs.mutedRooms.includes(currentRoomId)) return;

  // Room-type preference check
  const isPublicRoom = (currentRoomId === "public");
  if (isPublicRoom && !notifPrefs.publicRooms) return;
  if (!isPublicRoom && !notifPrefs.privateRooms) return;

  // Play sound directly if enabled (Always ping for new messages, even if tab is visible)
  if (notifPrefs.sound) {
    playNotificationSound();
  }

  // If tab is visible, don't show OS notification popup, just rely on the sound/UI
  if (!document.hidden) return;

  if (!isNotificationApiSupported() || Notification.permission !== "granted") return;

  // Trigger vibration directly (notification API vibrate is unreliable on Android)
  if (notifPrefs.vibrate && navigator.vibrate) {
    try { navigator.vibrate([150, 80, 150]); } catch(e) {}
  }

  const options = {
    body: "New secure message received",
    icon: "/logo.jpg",
    badge: "/badge-mono.png",
    tag: "shareli-" + message.id,
    renotify: true,
    requireInteraction: false,
    silent: !notifPrefs.sound // Let the OS play its default notification sound if sound is enabled
  };

  // Also pass vibrate pattern (works on some Android versions)
  if (notifPrefs.vibrate) {
    options.vibrate = [150, 80, 150];
  }

  try {
    // Use Service Worker notification (works on mobile even on first load without controller yet)
    if ('serviceWorker' in navigator) {
      const registration = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((_, reject) => setTimeout(() => reject(new Error('SW ready timeout')), 3000))
      ]).catch(() => null);
      if (registration && typeof registration.showNotification === 'function') {
        await registration.showNotification("Shareli", options);
        return;
      }
    }

    // Fallback: try direct Notification constructor (desktop only)
    if (isNotificationApiSupported()) {
      const notif = new Notification("Shareli", options);
      notif.onclick = () => {
        window.focus();
        notif.close();
      };
      setTimeout(() => notif.close(), 5000);
    }
  } catch (err) {
    console.warn("Notification failed:", err);
  }
}

// ═══════════════════════════════════════════════
//  QR CODE SCANNER
// ═══════════════════════════════════════════════
(function initQrScanner() {
  const scannerModal = document.getElementById("qr-scanner-modal");
  const scannerVideo = document.getElementById("qr-scanner-video");
  const scannerStatus = document.getElementById("qr-scanner-status");
  const closeScannerBtn = document.getElementById("close-qr-scanner");
  const scanQrBtn = document.getElementById("scan-qr-btn");
  const scanFromQrModal = document.getElementById("scan-from-qr-modal");

  if (!scannerModal || !scannerVideo) return;

  let cameraStream = null;
  let scanInterval = null;
  let scanning = false;

  function openScanner() {
    // Close QR show modal if open
    if (qrModal) { qrModal.classList.add("hidden"); qrModal.setAttribute("aria-hidden", "true"); }
    // Close sidebar on mobile
    const sidebar = document.getElementById("sidebar");
    const sidebarOverlay = document.getElementById("sidebar-overlay");
    if (sidebar && window.innerWidth <= 920) {
      sidebar.classList.remove("open");
      if (sidebarOverlay) sidebarOverlay.classList.add("hidden");
    }

    scannerModal.classList.remove("hidden");
    scannerModal.setAttribute("aria-hidden", "false");
    scannerStatus.textContent = "Initializing camera...";
    scannerStatus.classList.remove("qr-scanner-success");
    scanning = true;
    startCamera();
  }

  function closeScanner() {
    scanning = false;
    scannerModal.classList.add("hidden");
    scannerModal.setAttribute("aria-hidden", "true");
    stopCamera();
  }

  async function startCamera() {
    try {
      // Prefer back camera on mobile
      cameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 640 } }
      });
      if (!scanning) {
        stopCamera();
        return;
      }
      scannerVideo.srcObject = cameraStream;
      await scannerVideo.play();
      if (!scanning) {
        stopCamera();
        return;
      }
      scannerStatus.textContent = "Scanning...";

      // Start QR detection loop
      if ('BarcodeDetector' in window) {
        startNativeDetection();
      } else {
        // Fallback: use canvas + manual detection attempt
        startCanvasFallback();
      }
    } catch (err) {
      console.warn("Camera error:", err);
      if (err.name === "NotAllowedError") {
        scannerStatus.textContent = "Camera permission denied";
        showToast("Camera permission is required to scan QR codes");
      } else if (err.name === "NotFoundError") {
        scannerStatus.textContent = "No camera found";
        showToast("No camera found on this device");
      } else {
        scannerStatus.textContent = "Camera error";
        showToast("Could not access camera: " + err.message);
      }
    }
  }

  function stopCamera() {
    if (scanInterval) { clearInterval(scanInterval); scanInterval = null; }
    if (cameraStream) {
      cameraStream.getTracks().forEach(track => track.stop());
      cameraStream = null;
    }
    scannerVideo.srcObject = null;
  }

  // Native BarcodeDetector (Chrome 83+, Edge, Safari 17.2+)
  async function startNativeDetection() {
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    scanInterval = setInterval(async () => {
      if (!scanning || scannerVideo.readyState < 2) return;
      try {
        const barcodes = await detector.detect(scannerVideo);
        if (barcodes.length > 0) {
          handleQrResult(barcodes[0].rawValue);
        }
      } catch (e) { /* ignore frame errors */ }
    }, 250);
  }

  // Fallback for Firefox and older browsers
  function startCanvasFallback() {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    scannerStatus.textContent = "Scanning (compatibility mode)...";

    // Try to dynamically load jsQR from CDN for Firefox support
    if (!window.jsQR) {
      const script = document.createElement("script");
      script.src = "/vendor/jsqr.js?v=82";
      script.onload = () => startJsQrLoop(canvas, ctx);
      script.onerror = () => {
        scannerStatus.textContent = "QR scanning not supported";
        showToast("Your browser doesn't support QR scanning. Try Chrome or Edge.");
      };
      document.head.appendChild(script);
    } else {
      startJsQrLoop(canvas, ctx);
    }
  }

  function startJsQrLoop(canvas, ctx) {
    scanInterval = setInterval(() => {
      if (!scanning || scannerVideo.readyState < 2) return;
      canvas.width = scannerVideo.videoWidth;
      canvas.height = scannerVideo.videoHeight;
      ctx.drawImage(scannerVideo, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (window.jsQR) {
        const code = window.jsQR(imageData.data, imageData.width, imageData.height);
        if (code && code.data) {
          handleQrResult(code.data);
        }
      }
    }, 300);
  }

  function handleQrResult(rawValue) {
    if (!rawValue || !scanning) return;

    // Security: Only accept Shareli URLs
    let url;
    try { url = new URL(rawValue); } catch { return; }

    const trusted = url.origin === location.origin || ['https://shareli.online', 'https://www.shareli.online'].includes(url.origin);
    if (!trusted || url.username || url.password || !['/', '/index.html'].includes(url.pathname) ||
        [...url.searchParams.keys()].some(key => key !== 'room')) {
      scannerStatus.textContent = "Not a Shareli QR code";
      return;
    }

    // Success!
    scanning = false;
    scannerStatus.textContent = "✓ Room found! Joining...";
    scannerStatus.classList.add("qr-scanner-success");

    // Vibrate on success
    if (navigator.vibrate) try { navigator.vibrate(200); } catch(e) {}

    // Navigate after short delay for visual feedback
    setTimeout(() => {
      closeScanner();
      window.location.href = rawValue;
    }, 800);
  }

  // Event listeners
  if (scanQrBtn) scanQrBtn.addEventListener("click", openScanner);
  if (scanFromQrModal) scanFromQrModal.addEventListener("click", openScanner);
  if (closeScannerBtn) closeScannerBtn.addEventListener("click", closeScanner);
  const closeQrScannerX = document.getElementById("close-qr-scanner-x");
  if (closeQrScannerX) closeQrScannerX.addEventListener("click", closeScanner);

  // Close on overlay click / Escape
  scannerModal.addEventListener("click", (e) => { if (e.target === scannerModal) closeScanner(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !scannerModal.classList.contains("hidden")) closeScanner();
  });
})();

connect();
setInterval(updateCountdowns, 1000);

// Native Online / Offline event listeners for instant reconnection
window.addEventListener("online", () => {
  if (isAwaitingPassword) return;
  console.log("[Shareli] Network online event detected — reconnecting immediately");
  showToast("Internet connection restored. Reconnecting...", 2200);
  forceReconnect("network_online");
});

window.addEventListener("offline", () => {
  console.log("[Shareli] Network offline event detected");
  setConnection("Offline (No Internet)", "offline");
  updateSendState();
  showToast("You are currently offline. Will reconnect automatically once online.", 3200);
});

let lastResumeCheck = 0;
function checkAndRecoverConnection(reason) {
  if (isAwaitingPassword || intentionalDisconnect) return;
  const now = Date.now();
  // Prevent duplicate concurrent reconnect storms when visibilitychange and focus fire simultaneously
  if (now - lastResumeCheck < 1500) return;
  lastResumeCheck = now;

  if (isConnecting || (socket && socket.readyState === WebSocket.CONNECTING)) return;

  if (!isConnectionHealthy(25000)) {
    console.log(`[Shareli] ${reason}: connection was not healthy. Reconnecting...`);
    forceReconnect(reason);
  }
}

// Auto-reconnect on mobile tab resume / focus (e.g. returning from lock screen, other tabs, file picker)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    checkAndRecoverConnection("tab_visible");
  }
});

window.addEventListener("focus", () => {
  checkAndRecoverConnection("window_focus");
});

// Periodic background watchdog: check connection health every 15 seconds
setInterval(() => {
  if (isAwaitingPassword || intentionalDisconnect) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  if (isConnecting || (socket && socket.readyState === WebSocket.CONNECTING)) return;
  if (!isConnected && !reconnectTimer) {
    console.log("[Shareli] Watchdog noticed disconnected state without timer. Reconnecting...");
    forceReconnect("periodic_watchdog");
  }
}, 15000);

// Register Service Worker for PWA + Notifications + Web Share Target
if ('serviceWorker' in navigator) {
  const installWorker = () => navigator.serviceWorker.register('/sw.js')
    .then((registration) => {
      console.log('ServiceWorker registered:', registration.scope);
    })
    .catch((err) => {
      console.warn('ServiceWorker registration failed:', err);
    });
  // Keep precaching off the critical connection path, even on a slow link.
  let workerTimer;
  function startWorker() {
    clearTimeout(workerTimer);
    window.removeEventListener('shareli-connected', startWorker);
    void installWorker();
  }
  window.addEventListener('shareli-connected', startWorker);
  workerTimer = setTimeout(startWorker, 8000);
}

// Check for shared content from Web Share Target API
if (typeof checkWebShareTarget === "function") {
  checkWebShareTarget();
}



// Draft previews are explicit, separately remembered choices for public/private rooms.
document.getElementById('live-preview-toggle').addEventListener('change', (event) => {
  preferences.setItem(`shareli-live-preview-${currentRoomId === 'public' ? 'public' : 'private'}`, String(event.target.checked));
  clearTimeout(typingTimer);
  lastTypingSentText = '';
  lastTypingSentTime = 0;
  if (event.target.checked) sendTypingSoon();
  else send({ type: 'typing', text: '' });
});

// Keep keyboard focus inside open dialogs, and out of the closed mobile sidebar.
(() => {
  const dialogs = [...document.querySelectorAll('.modal-overlay, #lightbox')];
  const shell = document.querySelector('.app-shell');
  const sidebar = document.getElementById('sidebar');
  const workspace = document.querySelector('.workspace');
  const smallScreen = window.matchMedia('(max-width: 920px)');
  let active = null;
  let opener = null;
  const focusable = dialog => [...dialog.querySelectorAll('button, a[href], input, select, textarea, [tabindex="0"]')]
    .filter(el => !el.disabled && !el.closest('[hidden], .hidden') && el.getClientRects().length);
  function syncFocus() {
    const next = dialogs.filter(el => !el.classList.contains('hidden')).at(-1) || null;
    if (!smallScreen.matches && sidebar?.classList.contains('open')) {
      sidebar.classList.remove('open');
      sidebarOverlay?.classList.remove('active');
      sidebarOverlay?.classList.add('hidden');
    }
    const drawerOpen = smallScreen.matches && sidebar?.classList.contains('open');
    if (sidebar) sidebar.inert = smallScreen.matches && !drawerOpen;
    if (workspace) workspace.inert = Boolean(drawerOpen);
    toggleSidebarBtn?.setAttribute('aria-expanded', String(Boolean(drawerOpen)));
    if (next === active) return;
    if (next && !active) opener = document.activeElement;
    active = next;
    if (shell) shell.inert = Boolean(active);
    for (const dialog of dialogs) dialog.inert = Boolean(active && dialog !== active);
    if (active) {
      active.setAttribute('aria-hidden', 'false');
      (focusable(active)[0] || active).focus();
    } else if (opener?.isConnected && !opener.closest('[inert]')) opener.focus();
  }
  const observer = new MutationObserver(syncFocus);
  dialogs.forEach(dialog => observer.observe(dialog, { attributes: true, attributeFilter: ['class'] }));
  if (sidebar) observer.observe(sidebar, { attributes: true, attributeFilter: ['class'] });
  smallScreen.addEventListener('change', syncFocus);
  document.addEventListener('keydown', event => {
    if (!active && event.key === 'Escape' && smallScreen.matches && sidebar?.classList.contains('open')) {
      toggleSidebar();
      return;
    }
    if (!active) return;
    if (event.key === 'Escape') {
      const close = active.querySelector('.notif-close-btn, #lightbox-close');
      if (close) { event.preventDefault(); close.click(); }
    } else if (event.key === 'Tab') {
      const items = focusable(active);
      const first = items[0] || active, last = items.at(-1) || active;
      if (event.shiftKey && (document.activeElement === first || !active.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (document.activeElement === last || !active.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
    }
  }, true);
  document.addEventListener('focusin', event => {
    if (active && !active.contains(event.target)) (focusable(active)[0] || active).focus();
  });
  syncFocus();
})();

// A room-level recovery control remains available even after hidden messages expire.
document.getElementById('unhide-senders')?.addEventListener('click', () => {
  blockedSenders = blockedSenders.filter(b => b.room !== currentRoomId && b.until > Date.now());
  try { preferences.setItem('shareli_blocks', JSON.stringify(blockedSenders)); } catch {}
  messagesEl.querySelectorAll('.message-card[data-blocked="true"]').forEach(card => card.remove());
  renderMessages(); renderTypingDrafts(); renderPinnedMessage();
  document.getElementById('board-menu')?.classList.add('hidden');
  showToast('All senders in this room are visible again.');
});

const dataSaverControl = document.getElementById('attachment-autoload');
function updateDataSaverControl() {
  if (dataSaverControl) dataSaverControl.textContent = `Data saver: ${dataSaverEnabled() ? 'On' : 'Off'}`;
}
dataSaverControl?.addEventListener('click', () => {
  const enabled = !dataSaverEnabled();
  try { preferences.setItem('shareli-data-saver', enabled ? 'on' : 'off'); } catch {}
  updateDataSaverControl(); renderMessages(); refreshAttachmentStatuses();
  showToast(enabled ? 'Data saver on: choose when to receive files.' : 'Files appear automatically as you view the chat.');
});
updateDataSaverControl();
document.getElementById('clear-attachment-cache')?.addEventListener('click', async () => {
  await window.ShareliAttachments.clear();
  showToast('Saved attachment cache cleared. Files already open remain until you leave this page.');
});

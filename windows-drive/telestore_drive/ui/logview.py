"""Settings → Log → View: the end of the drive's log, kept up to date while it's open, with a search
box and problems shown in colour."""

import os

from PySide6.QtCore import Qt, QTimer
from PySide6.QtGui import QColor, QFont, QSyntaxHighlighter, QTextCharFormat
from PySide6.QtWidgets import QCheckBox, QDialog, QHBoxLayout, QLineEdit, QPlainTextEdit, QPushButton, QVBoxLayout

from telestore_drive import logs

TAIL_BYTES = 768 * 1024
REFRESH_MS = 2000
PROBLEM_WORDS = ("[ERROR]", "[WARNING]", "Traceback", "Error:")
NOTE_WORDS = ("asked for again", "waited", "failed", "slow", "wait ")


def _format(color: str, bold: bool = False) -> QTextCharFormat:
    f = QTextCharFormat()
    f.setForeground(QColor(color))
    if bold:
        f.setFontWeight(QFont.Bold)
    return f


class _Colours(QSyntaxHighlighter):
    ERROR, WARNING, NOTE, SPEED = _format("#d32f2f", True), _format("#e65100"), _format("#8d6e00"), _format("#1565c0")

    def highlightBlock(self, text: str) -> None:
        if "[ERROR]" in text or text.startswith(("Traceback", "  File ")) or text.endswith("Error"):
            style = self.ERROR
        elif "[WARNING]" in text:
            style = self.WARNING
        elif "From Telegram:" in text or text.find("Streamed ") > 0 or "Speed test" in text:
            style = self.SPEED
        elif any(w in text for w in NOTE_WORDS):
            style = self.NOTE
        else:
            return
        self.setFormat(0, len(text), style)


def keep_lines(text: str, search: str, problems_only: bool) -> str:
    """The lines of [text] containing [search] (any case), and only problems if asked."""
    search = search.strip().casefold()
    if not search and not problems_only:
        return text
    out = []
    for line in text.splitlines():
        if search and search not in line.casefold():
            continue
        if problems_only and not any(w in line for w in PROBLEM_WORDS):
            continue
        out.append(line)
    return "\n".join(out)


class LogWindow(QDialog):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setWindowTitle("TeleStore Drive log")
        self.resize(980, 620)
        self.text = QPlainTextEdit()
        self.text.setReadOnly(True)
        self.text.setLineWrapMode(QPlainTextEdit.NoWrap)
        mono = QFont("Consolas")
        mono.setStyleHint(QFont.Monospace)
        mono.setPointSize(9)
        self.text.setFont(mono)
        self.colours = _Colours(self.text.document())
        self.search = QLineEdit()
        self.search.setPlaceholderText("Search the log (for example: failed, waited, a file's name)")
        self.search.textChanged.connect(lambda: self.reload(force=True))
        self.problems = QCheckBox("Only problems")
        self.problems.toggled.connect(lambda: self.reload(force=True))
        folder = QPushButton("Open log folder")
        folder.clicked.connect(self._open_folder)
        bar = QHBoxLayout()
        bar.addWidget(self.search, 1)
        bar.addWidget(self.problems)
        bar.addWidget(folder)
        layout = QVBoxLayout(self)
        layout.addLayout(bar)
        layout.addWidget(self.text, 1)
        self.shown = None
        self.timer = QTimer(self)
        self.timer.timeout.connect(self.reload)
        self.timer.start(REFRESH_MS)
        self.reload(force=True)

    def reload(self, force: bool = False) -> None:
        text = keep_lines(logs.read_tail(TAIL_BYTES), self.search.text(), self.problems.isChecked())
        if text == self.shown and not force:
            return
        bar = self.text.verticalScrollBar()
        at_end = force or bar.value() >= bar.maximum() - 4
        keep = bar.value()
        self.shown = text
        self.text.setPlainText(text or "Nothing here yet.")
        bar.setValue(bar.maximum() if at_end else keep)  # new lines follow only if it's at the end

    def _open_folder(self) -> None:
        from telestore_drive.ui.panel import open_folder  # (panel opens this window)
        open_folder(os.path.dirname(logs.log_path()))

    def closeEvent(self, event) -> None:
        self.timer.stop()
        super().closeEvent(event)

    def keyPressEvent(self, event) -> None:
        if event.key() == Qt.Key_Escape:
            self.close()
            return
        super().keyPressEvent(event)

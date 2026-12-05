"""Signing in to TeleStore and to Telegram."""

from PySide6.QtWidgets import (QDialog, QFormLayout, QLabel, QLineEdit, QMessageBox, QPushButton, QStackedWidget,
                               QVBoxLayout, QWidget)

from telestore_drive import DEFAULT_SERVER
from telestore_drive.api import ApiError, TeleStoreApi
from telestore_drive.telegram import SignIn


def note(text: str) -> QLabel:
    label = QLabel(text)
    label.setWordWrap(True)
    label.setObjectName("muted")
    return label


def _error_label() -> QLabel:
    label = QLabel()
    label.setStyleSheet("color: #c62828;")
    label.setWordWrap(True)
    return label


class LoginDialog(QDialog):
    """TeleStore username and password (the same as on the website)."""

    def __init__(self, runner, server: str, username: str = "", parent=None):
        super().__init__(parent)
        self.runner = runner
        self.api = None
        self.setWindowTitle("Sign in to TeleStore")
        self.setMinimumWidth(420)
        self.server = QLineEdit(server)
        self.username = QLineEdit(username)
        self.password = QLineEdit()
        self.password.setEchoMode(QLineEdit.Password)
        self.error = _error_label()
        form = QFormLayout()
        form.addRow("Server", self.server)
        form.addRow("Username", self.username)
        form.addRow("Password", self.password)
        self.button = QPushButton("Sign in")
        self.button.setDefault(True)
        self.button.clicked.connect(self._sign_in)
        layout = QVBoxLayout(self)
        layout.addWidget(note("Use the same username and password as on the TeleStore website."))
        layout.addLayout(form)
        layout.addWidget(self.error)
        layout.addWidget(self.button)
        (self.password if username else self.username).setFocus()

    def _sign_in(self) -> None:
        user, password = self.username.text().strip(), self.password.text()  # read here, on the window's thread
        if not user or not password:
            self.error.setText("Enter your username and password.")
            return
        api = TeleStoreApi(self.server.text().strip() or DEFAULT_SERVER)
        self.button.setEnabled(False)
        self.error.setText("Signing in…")

        def ok(_):
            self.api = api
            self.accept()

        def failed(e):
            self.button.setEnabled(True)
            self.error.setText(str(e) if isinstance(e, ApiError) else f"Couldn't sign in: {e}")

        self.runner.run(lambda: api.login(user, password), ok, failed)


class TelegramDialog(QDialog):
    """Signs in to the person's own Telegram account: phone number, code, and the two-step password."""

    def __init__(self, runner, api_id: int, api_hash: str, parent=None):
        super().__init__(parent)
        self.runner = runner
        self.api_id, self.api_hash = api_id, api_hash
        self.sign_in = None
        self.setWindowTitle("Connect Telegram")
        self.setMinimumWidth(440)
        self.pages = QStackedWidget()
        self.phone = QLineEdit()
        self.phone.setPlaceholderText("+91 98765 43210")
        self.code = QLineEdit()
        self.password = QLineEdit()
        self.password.setEchoMode(QLineEdit.Password)
        for text, field in (
            ("Your Telegram phone number, with the country code. Use the account that owns your TeleStore "
             "storage channel: the drive reads and uploads your files with it, straight from this PC.", self.phone),
            ("Telegram sent a code to your Telegram app (or by SMS). Enter it here.", self.code),
            ("This account has two-step verification. Enter its password.", self.password),
        ):
            page = QWidget()
            box = QVBoxLayout(page)
            box.addWidget(note(text))
            box.addWidget(field)
            box.addStretch()
            self.pages.addWidget(page)
        self.error = _error_label()
        self.button = QPushButton("Send code")
        self.button.setDefault(True)
        self.button.clicked.connect(self._next)
        layout = QVBoxLayout(self)
        layout.addWidget(self.pages)
        layout.addWidget(self.error)
        layout.addWidget(self.button)
        layout.addWidget(note("Your Telegram sign-in is saved only on this PC, encrypted for your Windows account."))

    def _busy(self, text: str) -> None:
        self.button.setEnabled(False)
        self.error.setStyleSheet("color: palette(text);")
        self.error.setText(text)

    def _failed(self, e) -> None:
        self.button.setEnabled(True)
        self.error.setStyleSheet("color: #c62828;")
        self.error.setText(str(e))

    def _next(self) -> None:
        step = self.pages.currentIndex()
        if step == 0:
            phone = self.phone.text()
            if not phone.strip():
                return self._failed("Enter your phone number.")
            self._busy("Asking Telegram for a code…")

            async def send():
                if self.sign_in is None:  # made in the background loop, where it runs
                    self.sign_in = SignIn(self.api_id, self.api_hash)
                await self.sign_in.send_code(phone)

            self.runner.run(send(), lambda _: self._show(1, "Connect"), self._failed)
        elif step == 1:
            self._busy("Checking the code…")
            self.runner.run(self.sign_in.enter_code(self.code.text()),
                            lambda signed: self.accept() if signed else self._show(2, "Connect"), self._failed)
        else:
            self._busy("Checking the password…")
            self.runner.run(self.sign_in.enter_password(self.password.text()), lambda _: self.accept(), self._failed)

    def _show(self, page: int, button: str) -> None:
        self.pages.setCurrentIndex(page)
        self.button.setText(button)
        self.button.setEnabled(True)
        self.error.setText("")
        (self.code if page == 1 else self.password).setFocus()

    def reject(self) -> None:
        if self.sign_in:
            self.runner.run(self.sign_in.cancel())
        super().reject()


def confirm(parent, title: str, text: str) -> bool:
    return QMessageBox.question(parent, title, text, QMessageBox.Yes | QMessageBox.No, QMessageBox.No) == QMessageBox.Yes

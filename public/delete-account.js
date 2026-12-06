const form = document.querySelector('form');
const email = document.querySelector('#email');
const code = document.querySelector('#code');
const verification = document.querySelector('#verification');
const submit = form.querySelector('button[type=submit]');
const resend = document.querySelector('#resend');
const status = document.querySelector('#status');
let sent = false;

async function submitDeletion(confirm) {
  submit.disabled = true;
  resend.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch(
      '/api/v1/auth/account-deletion/' + (confirm ? 'confirm' : 'request'),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          confirm ? { email: email.value, code: code.value } : { email: email.value },
        ),
      },
    );
    if (!response.ok) {
      const message =
        response.status === 401
          ? 'This code is incorrect or expired.'
          : response.status === 429
            ? 'Please wait before requesting another code.'
            : 'The request could not be completed. Please try again.';
      status.textContent = message;
      return;
    }
    if (confirm) {
      form.replaceChildren(status);
      status.textContent =
        'Deletion complete. Any PYQDeck cloud accounts associated with this email address have been removed.';
      return;
    }
    sent = true;
    email.readOnly = true;
    verification.hidden = false;
    code.disabled = false;
    code.required = true;
    code.value = '';
    submit.textContent = 'Permanently delete account';
    resend.hidden = false;
    status.textContent = 'Check your email for a six-digit verification code.';
    code.focus();
  } catch {
    status.textContent = 'Connection lost. Please try again.';
  } finally {
    submit.disabled = false;
    resend.disabled = false;
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  void submitDeletion(sent);
});
resend.addEventListener('click', () => {
  void submitDeletion(false);
});

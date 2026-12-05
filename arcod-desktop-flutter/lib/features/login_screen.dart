import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/providers.dart';
import '../core/auth/auth_backend.dart';
import '../core/config.dart';
import '../core/platform.dart';
import '../widgets/background.dart';
import '../widgets/common.dart';

enum _Step { signIn, signUp, confirm, reset }

class LoginScreen extends ConsumerStatefulWidget {
  const LoginScreen({super.key});

  @override
  ConsumerState<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends ConsumerState<LoginScreen> {
  _Step _step = _Step.signIn;
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _password2 = TextEditingController();
  final _code = TextEditingController();
  bool _busy = false;
  bool _accepted = false;
  bool _showPassword = false;
  String? _error;
  String? _info;
  int _resendCooldown = 0;

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    _password2.dispose();
    _code.dispose();
    super.dispose();
  }

  void _go(_Step s) => setState(() {
        _step = s;
        _error = null;
        _info = null;
      });

  Future<void> _run(Future<void> Function() action) async {
    setState(() {
      _busy = true;
      _error = null;
      _info = null;
    });
    try {
      await action();
    } on AuthFailure catch (e) {
      if (!mounted) return;
      setState(() => _error = e.message);
      if (e.needsConfirmation) _go(_Step.confirm);
    } catch (_) {
      if (mounted) setState(() => _error = 'Something went wrong. Please try again.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  bool get _emailOk => RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$').hasMatch(_email.text.trim());

  Future<void> _submit() async {
    final auth = ref.read(authBackendProvider);
    switch (_step) {
      case _Step.signIn:
        if (!_accepted) return setState(() => _error = 'Please accept the Terms of Use and Privacy Policy first.');
        if (!_emailOk || _password.text.isEmpty) return setState(() => _error = 'Enter your e-mail and password.');
        await _run(() => auth.signIn(_email.text, _password.text));
      case _Step.signUp:
        if (!_accepted) return setState(() => _error = 'Please accept the Terms of Use and Privacy Policy first.');
        if (!_emailOk) return setState(() => _error = 'Enter a valid e-mail address.');
        if (_password.text.length < 8) return setState(() => _error = 'Use a password of at least 8 characters.');
        if (_password.text != _password2.text) return setState(() => _error = 'The passwords don’t match.');
        await _run(() async {
          await auth.signUp(_email.text, _password.text);
          if (mounted) {
            _go(_Step.confirm);
            setState(() => _info = 'We sent a 6-digit code to ${_email.text.trim()}.');
          }
        });
      case _Step.confirm:
        if (_code.text.trim().length < 6) return setState(() => _error = 'Enter the 6-digit code from your e-mail.');
        await _run(() => auth.confirmSignUp(_email.text, _code.text));
      case _Step.reset:
        if (!_emailOk) return setState(() => _error = 'Enter your e-mail address.');
        await _run(() async {
          await auth.sendPasswordReset(_email.text);
          if (mounted) setState(() => _info = 'If an account exists for that address, a reset link is on its way. Follow it, then come back and sign in.');
        });
    }
  }

  Future<void> _resend() async {
    if (_resendCooldown > 0) return;
    await _run(() async {
      await ref.read(authBackendProvider).resendSignUp(_email.text);
      if (mounted) setState(() => _info = 'A new code was sent.');
    });
    setState(() => _resendCooldown = 60);
    for (var i = 0; i < 60 && mounted; i++) {
      await Future<void>.delayed(const Duration(seconds: 1));
      if (mounted) setState(() => _resendCooldown--);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final palette = ref.watch(paletteProvider);
    final animated = ref.watch(settingsProvider.select((s) => s.animatedBackground));

    final title = switch (_step) {
      _Step.signIn => 'Welcome back',
      _Step.signUp => 'Create your account',
      _Step.confirm => 'Check your e-mail',
      _Step.reset => 'Reset your password',
    };
    final primaryLabel = switch (_step) {
      _Step.signIn => 'Sign in',
      _Step.signUp => 'Create account',
      _Step.confirm => 'Confirm',
      _Step.reset => 'Send reset link',
    };

    return Scaffold(
      body: Stack(children: [
        Positioned.fill(child: FuturisticBackground(palette: palette, animated: animated)),
        Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 430),
              child: Glass(
                padding: const EdgeInsets.fromLTRB(32, 32, 32, 26),
                radius: 22,
                alpha: 0.88,
                child: AutofillGroup(
                  child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    Center(child: Text('ARCOD', style: TextStyle(fontFamily: 'Meub', fontSize: 30, color: cs.onSurface, letterSpacing: 1))),
                    const SizedBox(height: 4),
                    Center(child: Text('Desktop', style: TextStyle(color: cs.onSurfaceVariant, fontWeight: FontWeight.w600, letterSpacing: 3, fontSize: 12))),
                    const SizedBox(height: 26),
                    Text(title, textAlign: TextAlign.center, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
                    const SizedBox(height: 20),
                    if (_step != _Step.confirm) ...[
                      TextField(
                        controller: _email,
                        enabled: !_busy,
                        keyboardType: TextInputType.emailAddress,
                        autofillHints: const [AutofillHints.email],
                        textInputAction: TextInputAction.next,
                        decoration: const InputDecoration(labelText: 'E-mail', prefixIcon: Icon(Icons.mail_outline_rounded)),
                      ),
                      const SizedBox(height: 12),
                    ],
                    if (_step == _Step.signIn || _step == _Step.signUp) ...[
                      TextField(
                        controller: _password,
                        enabled: !_busy,
                        obscureText: !_showPassword,
                        autofillHints: [_step == _Step.signIn ? AutofillHints.password : AutofillHints.newPassword],
                        textInputAction: _step == _Step.signIn ? TextInputAction.done : TextInputAction.next,
                        onSubmitted: (_) => _step == _Step.signIn ? _submit() : null,
                        decoration: InputDecoration(
                          labelText: 'Password',
                          prefixIcon: const Icon(Icons.lock_outline_rounded),
                          suffixIcon: IconButton(icon: Icon(_showPassword ? Icons.visibility_off_rounded : Icons.visibility_rounded, size: 20), onPressed: () => setState(() => _showPassword = !_showPassword)),
                        ),
                      ),
                      const SizedBox(height: 12),
                    ],
                    if (_step == _Step.signUp) ...[
                      TextField(
                        controller: _password2,
                        enabled: !_busy,
                        obscureText: !_showPassword,
                        onSubmitted: (_) => _submit(),
                        decoration: const InputDecoration(labelText: 'Confirm password', prefixIcon: Icon(Icons.lock_outline_rounded)),
                      ),
                      const SizedBox(height: 12),
                    ],
                    if (_step == _Step.confirm) ...[
                      Text(_info ?? 'Enter the 6-digit code we sent to ${_email.text.trim()}.', textAlign: TextAlign.center, style: TextStyle(color: cs.onSurfaceVariant, height: 1.4)),
                      const SizedBox(height: 14),
                      TextField(
                        controller: _code,
                        enabled: !_busy,
                        autofocus: true,
                        keyboardType: TextInputType.number,
                        maxLength: 6,
                        textAlign: TextAlign.center,
                        style: const TextStyle(fontSize: 24, letterSpacing: 8, fontWeight: FontWeight.w700),
                        onSubmitted: (_) => _submit(),
                        decoration: const InputDecoration(counterText: '', hintText: '······'),
                      ),
                      const SizedBox(height: 4),
                    ],
                    if (_step == _Step.signIn || _step == _Step.signUp)
                      Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Checkbox(value: _accepted, onChanged: _busy ? null : (v) => setState(() => _accepted = v ?? false)),
                        Expanded(
                          child: Padding(
                            padding: const EdgeInsets.only(top: 12),
                            child: Wrap(children: [
                              Text('I accept the ', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5)),
                              _LinkText('Terms of Use', () => openWeb(kWebBase)),
                              Text(' and ', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5)),
                              _LinkText('Privacy Policy', () => openWeb(kWebBase)),
                            ]),
                          ),
                        ),
                      ]),
                    if (_error != null) ...[
                      const SizedBox(height: 10),
                      _Banner(text: _error!, color: cs.error, icon: Icons.error_outline_rounded),
                    ],
                    if (_info != null && _step != _Step.confirm) ...[
                      const SizedBox(height: 10),
                      _Banner(text: _info!, color: cs.primary, icon: Icons.mark_email_read_outlined),
                    ],
                    const SizedBox(height: 16),
                    FilledButton(
                      onPressed: _busy ? null : _submit,
                      child: _busy ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2.4)) : Text(primaryLabel),
                    ),
                    const SizedBox(height: 14),
                    if (_step == _Step.signIn) ...[
                      Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                        TextButton(onPressed: _busy ? null : () => _go(_Step.reset), child: const Text('Forgot password?')),
                        TextButton(onPressed: _busy ? null : () => _go(_Step.signUp), child: const Text('Create an account')),
                      ]),
                    ] else if (_step == _Step.confirm) ...[
                      Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                        TextButton(onPressed: _busy ? null : () => _go(_Step.signIn), child: const Text('Back to sign in')),
                        TextButton(onPressed: _busy || _resendCooldown > 0 ? null : _resend, child: Text(_resendCooldown > 0 ? 'Resend in ${_resendCooldown}s' : 'Resend code')),
                      ]),
                    ] else
                      Center(child: TextButton(onPressed: _busy ? null : () => _go(_Step.signIn), child: const Text('Back to sign in'))),
                  ]),
                ),
              ),
            ),
          ),
        ),
      ]),
    );
  }
}

class _LinkText extends StatelessWidget {
  const _LinkText(this.text, this.onTap);
  final String text;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => MouseRegion(
        cursor: SystemMouseCursors.click,
        child: GestureDetector(onTap: onTap, child: Text(text, style: TextStyle(color: Theme.of(context).colorScheme.primary, fontSize: 12.5, decoration: TextDecoration.underline))),
      );
}

class _Banner extends StatelessWidget {
  const _Banner({required this.text, required this.color, required this.icon});
  final String text;
  final Color color;
  final IconData icon;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(color: color.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(10), border: Border.all(color: color.withValues(alpha: 0.4))),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Icon(icon, size: 18, color: color),
          const SizedBox(width: 10),
          Expanded(child: Text(text, style: const TextStyle(fontSize: 13, height: 1.35))),
        ]),
      );
}

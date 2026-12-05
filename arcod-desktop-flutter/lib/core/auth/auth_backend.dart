import 'dart:async';

import 'package:dio/dio.dart';
import 'package:supabase_flutter/supabase_flutter.dart' as sb;

import '../config.dart';

/// User-presentable auth failure.
class AuthFailure implements Exception {
  AuthFailure(this.message, {this.needsConfirmation = false});
  final String message;

  /// The account exists but the e-mail is not confirmed yet: the UI should offer the OTP step.
  final bool needsConfirmation;

  @override
  String toString() => message;
}

abstract class AuthBackend {
  bool get signedIn;
  String? get email;

  /// Emits whenever the signed-in state changes.
  Stream<bool> get changes;

  /// A valid access token, refreshed when it is about to expire or [forceRefresh] is set.
  Future<String?> accessToken({bool forceRefresh = false});

  Future<void> signIn(String email, String password);
  Future<void> signUp(String email, String password);
  Future<void> confirmSignUp(String email, String code);
  Future<void> resendSignUp(String email);
  Future<void> sendPasswordReset(String email);
  Future<void> signOut();
}

/// Real implementation over Supabase Auth (same project as the website).
class SupabaseAuthBackend implements AuthBackend {
  SupabaseAuthBackend({Dio? http}) : _http = http ?? Dio();

  final Dio _http;
  sb.GoTrueClient get _auth => sb.Supabase.instance.client.auth;

  @override
  bool get signedIn => _auth.currentSession != null;

  @override
  String? get email => _auth.currentUser?.email;

  @override
  Stream<bool> get changes => _auth.onAuthStateChange.map((e) => e.session != null).distinct();

  @override
  Future<String?> accessToken({bool forceRefresh = false}) async {
    var session = _auth.currentSession;
    if (session == null) return null;
    final expiresAt = session.expiresAt; // seconds since epoch
    final nearExpiry = expiresAt != null && DateTime.now().millisecondsSinceEpoch / 1000 > expiresAt - 60;
    if (forceRefresh || nearExpiry) {
      try {
        final res = await _auth.refreshSession();
        session = res.session ?? session;
      } on sb.AuthException {
        // Refresh token revoked/expired: the session is gone.
        return null;
      }
    }
    return session.accessToken;
  }

  AuthFailure _map(sb.AuthException e) {
    final m = e.message.toLowerCase();
    if (m.contains('email not confirmed')) {
      return AuthFailure('Please confirm your e-mail first.', needsConfirmation: true);
    }
    if (m.contains('invalid login') || m.contains('invalid credentials')) {
      return AuthFailure('Wrong e-mail or password.');
    }
    if (m.contains('already registered') || m.contains('already been registered')) {
      return AuthFailure('An account with this e-mail already exists. Try signing in.');
    }
    if (m.contains('rate limit') || e.statusCode == '429') {
      return AuthFailure('Too many attempts. Please wait a moment and try again.');
    }
    if (m.contains('token has expired') || m.contains('invalid') && m.contains('otp')) {
      return AuthFailure('That code is invalid or has expired.');
    }
    if (m.contains('password') && m.contains('characters')) {
      return AuthFailure(e.message);
    }
    return AuthFailure(e.message.isEmpty ? 'Authentication failed.' : e.message);
  }

  Future<T> _guard<T>(Future<T> Function() fn) async {
    try {
      return await fn();
    } on sb.AuthException catch (e) {
      throw _map(e);
    } on DioException {
      throw AuthFailure('Could not reach Arcod. Check your connection.');
    }
  }

  @override
  Future<void> signIn(String email, String password) =>
      _guard(() => _auth.signInWithPassword(email: email.trim(), password: password));

  @override
  Future<void> signUp(String email, String password) => _guard(() async {
        // Same pre-flight the website does: the backend may refuse some addresses.
        try {
          await _http.post<dynamic>('$kWebBase/api/auth/signup-policy',
              data: {'email': email.trim()},
              options: Options(headers: {'User-Agent': kUserAgent}, receiveTimeout: const Duration(seconds: 15)));
        } on DioException catch (e) {
          final data = e.response?.data;
          if (e.response != null && data is Map) {
            throw AuthFailure((data['message'] ?? data['error'] ?? 'Sign-up is not available for this address.').toString());
          }
          if (e.response != null) throw AuthFailure('Sign-up is not available right now.');
          rethrow;
        }
        await _auth.signUp(email: email.trim(), password: password, emailRedirectTo: kWebBase);
      });

  @override
  Future<void> confirmSignUp(String email, String code) =>
      _guard(() => _auth.verifyOTP(email: email.trim(), token: code.trim(), type: sb.OtpType.signup));

  @override
  Future<void> resendSignUp(String email) => _guard(() => _auth.resend(type: sb.OtpType.signup, email: email.trim()));

  @override
  Future<void> sendPasswordReset(String email) =>
      _guard(() => _auth.resetPasswordForEmail(email.trim(), redirectTo: '$kWebBase/reset-password'));

  @override
  Future<void> signOut() => _auth.signOut();
}

/// Dev/test only (`--dart-define=ARCOD_DEV_FAKE_AUTH=true`): pretends to be signed in so the app
/// can run against a local stub API. Never reachable in a normal build.
class FakeAuthBackend implements AuthBackend {
  FakeAuthBackend({this.token = 'dev-token'});
  final String token;
  final _controller = StreamController<bool>.broadcast();
  bool _in = true;

  @override
  bool get signedIn => _in;
  @override
  String? get email => 'dev@arcod.test';
  @override
  Stream<bool> get changes => _controller.stream;
  @override
  Future<String?> accessToken({bool forceRefresh = false}) async => _in ? token : null;
  @override
  Future<void> signIn(String email, String password) async {
    _in = true;
    _controller.add(true);
  }

  @override
  Future<void> signUp(String email, String password) async {}
  @override
  Future<void> confirmSignUp(String email, String code) async {
    _in = true;
    _controller.add(true);
  }

  @override
  Future<void> resendSignUp(String email) async {}
  @override
  Future<void> sendPasswordReset(String email) async {}
  @override
  Future<void> signOut() async {
    _in = false;
    _controller.add(false);
  }
}

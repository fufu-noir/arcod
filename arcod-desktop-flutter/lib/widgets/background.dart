import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../core/theme/palettes.dart';

/// Port of the website's "futuristic" backdrop: soft glow, faint grid, concentric arcs and
/// twinkling stars. Repaints at ~12 fps (not every frame) and stops entirely when [animated] is
/// false, so it stays cheap on laptops.
class FuturisticBackground extends StatefulWidget {
  const FuturisticBackground({super.key, required this.palette, required this.animated});
  final AppPalette palette;
  final bool animated;

  @override
  State<FuturisticBackground> createState() => _FuturisticBackgroundState();
}

class _FuturisticBackgroundState extends State<FuturisticBackground> {
  final ValueNotifier<double> _time = ValueNotifier(0);
  Timer? _timer;
  final Stopwatch _clock = Stopwatch()..start();

  @override
  void initState() {
    super.initState();
    _syncTimer();
  }

  @override
  void didUpdateWidget(FuturisticBackground old) {
    super.didUpdateWidget(old);
    if (old.animated != widget.animated) _syncTimer();
  }

  void _syncTimer() {
    _timer?.cancel();
    _timer = null;
    if (widget.animated) {
      _timer = Timer.periodic(const Duration(milliseconds: 83), (_) => _time.value = _clock.elapsedMilliseconds / 1000);
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _time.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => IgnorePointer(
        child: RepaintBoundary(
          child: CustomPaint(
            painter: _BackgroundPainter(widget.palette, _time),
            size: Size.infinite,
          ),
        ),
      );
}

class _BackgroundPainter extends CustomPainter {
  _BackgroundPainter(this.p, this.time) : super(repaint: time);
  final AppPalette p;
  final ValueNotifier<double> time;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = p.background);

    // glow
    final glowCenter = Offset(size.width / 2, size.height * 0.28);
    canvas.drawRect(
      Offset.zero & size,
      Paint()
        ..shader = RadialGradient(
          colors: [p.primary.withValues(alpha: 0.17), p.primary.withValues(alpha: 0)],
        ).createShader(Rect.fromCircle(center: glowCenter, radius: size.longestSide * 0.55)),
    );

    // grid
    final grid = Paint()
      ..color = p.foreground.withValues(alpha: 0.035)
      ..strokeWidth = 1;
    for (double x = 0; x < size.width; x += 48) {
      canvas.drawLine(Offset(x, 0), Offset(x, size.height), grid);
    }
    for (double y = 0; y < size.height; y += 48) {
      canvas.drawLine(Offset(0, y), Offset(size.width, y), grid);
    }

    // arcs
    final arc = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1;
    for (var k = 0; k < 4; k++) {
      arc.color = p.primary.withValues(alpha: 0.14 - k * 0.025);
      canvas.drawCircle(Offset(size.width / 2, size.height), 160 + k * 130, arc);
    }

    // stars
    final t = time.value;
    final star = Paint()..color = p.foreground;
    for (var i = 0; i < 46; i++) {
      final x = ((i * 211) % 997) / 997 * size.width;
      final y = ((i * 389) % 991) / 991 * size.height * 0.85;
      final twinkle = 0.12 + 0.55 * math.sin(t * 0.9 + i * 1.7).abs();
      star.color = p.foreground.withValues(alpha: twinkle);
      canvas.drawCircle(Offset(x, y), i < 12 ? 1.5 : 1, star);
    }
  }

  @override
  bool shouldRepaint(_BackgroundPainter old) => old.p != p;
}

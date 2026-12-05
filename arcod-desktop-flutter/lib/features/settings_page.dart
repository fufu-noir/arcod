import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../app/providers.dart';
import '../core/api/models.dart';
import '../core/config.dart';
import '../core/download/naming.dart';
import '../core/platform.dart';
import '../core/settings/app_settings.dart';
import '../core/theme/palettes.dart';
import '../widgets/common.dart';

class SettingsPage extends ConsumerWidget {
  const SettingsPage({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final s = ref.watch(settingsProvider);
    final notifier = ref.read(settingsProvider.notifier);
    final cs = Theme.of(context).colorScheme;
    final auth = ref.watch(authBackendProvider);
    final countries = ref.watch(countriesProvider).asData?.value ?? const <String>[];
    final policy = ref.watch(policyProvider).asData?.value;

    return PageBody(
      maxWidth: 860,
      child: Scrollbar(
        child: ListView(padding: const EdgeInsets.fromLTRB(32, 8, 32, 48), children: [
          const Text('Settings', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w800)),
          const SizedBox(height: 18),

          _Section(
            icon: Icons.folder_rounded,
            title: 'Download location',
            children: [
              Row(children: [
                Expanded(
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
                    decoration: BoxDecoration(color: cs.surfaceContainerHighest.withValues(alpha: 0.5), borderRadius: BorderRadius.circular(10), border: Border.all(color: cs.outline)),
                    child: Text(s.effectiveDownloadDir, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 13.5)),
                  ),
                ),
                const SizedBox(width: 10),
                FilledButton.icon(
                  onPressed: () async {
                    final dir = await FilePicker.getDirectoryPath(dialogTitle: 'Choose where Arcod saves your music');
                    if (dir != null) await notifier.update((x) => x.copyWith(downloadDir: dir));
                  },
                  icon: const Icon(Icons.folder_open_rounded, size: 18),
                  label: const Text('Browse…'),
                ),
              ]),
              const SizedBox(height: 10),
              Row(children: [
                TextButton.icon(onPressed: () => openFolder(s.effectiveDownloadDir), icon: const Icon(Icons.open_in_new_rounded, size: 16), label: const Text('Open')),
                if (s.downloadDir.isNotEmpty) TextButton.icon(onPressed: () => notifier.update((x) => x.copyWith(downloadDir: '')), icon: const Icon(Icons.restore_rounded, size: 16), label: const Text('Use default')),
              ]),
            ],
          ),

          _Section(
            icon: Icons.account_tree_rounded,
            title: 'Folders & file names',
            children: [
              _NamingEditor(settings: s, onChange: (t) => notifier.update((x) => x.copyWith(template: t))),
            ],
          ),

          _Section(
            icon: Icons.high_quality_rounded,
            title: 'Audio quality',
            children: [
              RadioGroup<int>(
                groupValue: s.quality,
                onChanged: (v) {
                  if (v != null) notifier.update((x) => x.copyWith(quality: v));
                },
                child: Column(children: [
                  for (final q in const [
                    (27, 'FLAC — up to 24-bit / 192 kHz', 'Best available (Hi-Res).'),
                    (7, 'FLAC — up to 24-bit / 96 kHz', 'Hi-Res, smaller files.'),
                    (6, 'FLAC — 16-bit / 44.1 kHz', 'CD quality, lossless.'),
                    (5, 'MP3 — 320 kbps', 'Small files, lossy.'),
                  ])
                    RadioListTile<int>(
                      value: q.$1,
                      title: Text(q.$2, style: const TextStyle(fontWeight: FontWeight.w600)),
                      subtitle: Text(q.$3),
                      contentPadding: EdgeInsets.zero,
                      dense: true,
                      activeColor: cs.primary,
                    ),
                ]),
              ),
              Text('Tracks are saved at the best quality the release offers, up to the level you choose.', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5)),
            ],
          ),

          _Section(
            icon: Icons.tune_rounded,
            title: 'Tagging & extras',
            children: [
              _SwitchRow(title: 'Embed cover art in files', value: s.embedCover, onChanged: (v) => notifier.update((x) => x.copyWith(embedCover: v))),
              _SwitchRow(title: 'Save cover.jpg in each album folder', value: s.saveCoverFile, onChanged: (v) => notifier.update((x) => x.copyWith(saveCoverFile: v))),
              const SizedBox(height: 8),
              _LabeledDropdown<LyricsMode>(
                label: 'Lyrics',
                value: s.lyricsMode,
                items: const {
                  LyricsMode.embed: 'Embed in the audio file',
                  LyricsMode.sidecar: 'Save as .lrc / .txt next to the file',
                  LyricsMode.both: 'Both',
                  LyricsMode.off: 'Don’t download lyrics',
                },
                onChanged: (v) => notifier.update((x) => x.copyWith(lyricsMode: v)),
              ),
              const SizedBox(height: 12),
              _LabeledDropdown<OnExisting>(
                label: 'If the file already exists',
                value: s.onExisting,
                items: const {
                  OnExisting.skip: 'Skip it (recommended)',
                  OnExisting.overwrite: 'Replace it',
                  OnExisting.keepBoth: 'Keep both (add “(2)”)',
                },
                onChanged: (v) => notifier.update((x) => x.copyWith(onExisting: v)),
              ),
              const SizedBox(height: 12),
              Row(children: [
                const Expanded(child: Text('Simultaneous track downloads')),
                SizedBox(
                  width: 220,
                  child: Row(children: [
                    Expanded(child: Slider(value: s.parallelTracks.toDouble(), min: 1, max: 4, divisions: 3, label: '${s.parallelTracks}', onChanged: (v) => notifier.update((x) => x.copyWith(parallelTracks: v.round())))),
                    SizedBox(width: 20, child: Text('${s.parallelTracks}', textAlign: TextAlign.right)),
                  ]),
                ),
              ]),
              _SwitchRow(title: 'Hide explicit releases in search', value: s.hideExplicit, onChanged: (v) => notifier.update((x) => x.copyWith(hideExplicit: v))),
            ],
          ),

          if (countries.isNotEmpty || (policy?.tidal ?? false))
            _Section(
              icon: Icons.public_rounded,
              title: 'Catalogue',
              children: [
                if (countries.isNotEmpty)
                  _LabeledDropdown<String>(
                    label: 'Region',
                    value: countries.contains(s.country) ? s.country : '',
                    items: {'': 'Automatic', for (final c in countries) c: c},
                    onChanged: (v) => notifier.update((x) => x.copyWith(country: v)),
                  ),
                if (policy?.tidal ?? false) ...[
                  const SizedBox(height: 12),
                  _LabeledDropdown<MusicSource>(
                    label: 'Default source',
                    value: s.source,
                    items: const {MusicSource.qobuz: 'Qobuz', MusicSource.tidal: 'Tidal (beta)'},
                    onChanged: (v) => notifier.update((x) => x.copyWith(source: v)),
                  ),
                ],
              ],
            ),

          _Section(
            icon: Icons.palette_rounded,
            title: 'Appearance',
            children: [
              Wrap(spacing: 14, runSpacing: 14, children: [
                for (final p in kPalettes)
                  Hover(
                    builder: (_, hover) => GestureDetector(
                      onTap: () => notifier.update((x) => x.copyWith(themeName: p.name)),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        AnimatedContainer(
                          duration: const Duration(milliseconds: 140),
                          width: 46,
                          height: 46,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            gradient: LinearGradient(colors: [p.background, p.primary], begin: Alignment.topLeft, end: Alignment.bottomRight, stops: const [0.35, 0.65]),
                            border: Border.all(color: s.themeName == p.name ? cs.onSurface : (hover ? cs.onSurfaceVariant : cs.outline), width: s.themeName == p.name ? 3 : 1.5),
                          ),
                        ),
                        const SizedBox(height: 6),
                        Text(p.name[0].toUpperCase() + p.name.substring(1), style: TextStyle(fontSize: 11.5, color: s.themeName == p.name ? cs.onSurface : cs.onSurfaceVariant)),
                      ]),
                    ),
                  ),
              ]),
              const SizedBox(height: 12),
              _SwitchRow(title: 'Animated background', subtitle: 'Turn off to save battery.', value: s.animatedBackground, onChanged: (v) => notifier.update((x) => x.copyWith(animatedBackground: v))),
            ],
          ),

          _Section(
            icon: Icons.person_rounded,
            title: 'Account',
            children: [
              Row(children: [
                Expanded(child: Text(auth.email ?? 'Signed in', style: const TextStyle(fontWeight: FontWeight.w600))),
                OutlinedButton.icon(onPressed: () => auth.signOut(), icon: const Icon(Icons.logout_rounded, size: 18), label: const Text('Sign out')),
              ]),
            ],
          ),

          _Section(
            icon: Icons.info_outline_rounded,
            title: 'About',
            children: [
              Text('Arcod Desktop $kAppVersion', style: const TextStyle(fontWeight: FontWeight.w600)),
              const SizedBox(height: 4),
              Text(policy == null ? 'Checking server…' : 'Server requires version ${policy.minVersion} or newer.', style: TextStyle(color: cs.onSurfaceVariant, fontSize: 12.5)),
              const SizedBox(height: 8),
              TextButton.icon(onPressed: () => openWeb(kWebBase), icon: const Icon(Icons.open_in_new_rounded, size: 16), label: const Text('arcod.xyz')),
            ],
          ),
        ]),
      ),
    );
  }
}

class _Section extends StatelessWidget {
  const _Section({required this.icon, required this.title, required this.children});
  final IconData icon;
  final String title;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.only(bottom: 18),
      child: Glass(
        padding: const EdgeInsets.fromLTRB(20, 18, 20, 18),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Icon(icon, size: 20, color: cs.primary),
            const SizedBox(width: 10),
            Text(title, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700)),
          ]),
          const SizedBox(height: 14),
          ...children,
        ]),
      ),
    );
  }
}

class _SwitchRow extends StatelessWidget {
  const _SwitchRow({required this.title, required this.value, required this.onChanged, this.subtitle});
  final String title;
  final String? subtitle;
  final bool value;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) => SwitchListTile(
        value: value,
        onChanged: onChanged,
        contentPadding: EdgeInsets.zero,
        dense: true,
        title: Text(title),
        subtitle: subtitle == null ? null : Text(subtitle!),
      );
}

class _LabeledDropdown<T> extends StatelessWidget {
  const _LabeledDropdown({required this.label, required this.value, required this.items, required this.onChanged});
  final String label;
  final T value;
  final Map<T, String> items;
  final ValueChanged<T> onChanged;

  @override
  Widget build(BuildContext context) => Row(children: [
        Expanded(child: Text(label)),
        SizedBox(
          width: 320,
          child: DropdownButtonFormField<T>(
            initialValue: value,
            isExpanded: true,
            decoration: const InputDecoration(contentPadding: EdgeInsets.symmetric(horizontal: 14, vertical: 10)),
            items: [for (final e in items.entries) DropdownMenuItem(value: e.key, child: Text(e.value, overflow: TextOverflow.ellipsis))],
            onChanged: (v) {
              if (v != null) onChanged(v);
            },
          ),
        ),
      ]);
}

/// Preset picker + free-form template with a live preview built from a sample track.
class _NamingEditor extends StatefulWidget {
  const _NamingEditor({required this.settings, required this.onChange});
  final AppSettings settings;
  final ValueChanged<String> onChange;

  @override
  State<_NamingEditor> createState() => _NamingEditorState();
}

class _NamingEditorState extends State<_NamingEditor> {
  late final TextEditingController _controller = TextEditingController(text: widget.settings.template);
  bool _multiDisc = false;

  static final _album = Album(
    id: 'sample',
    title: 'Midnight Signals',
    artistName: 'Aurora Nights',
    releaseDate: '2021-03-12',
    label: 'Arcod Records',
    genre: 'Electronic',
    tracksCount: 12,
    maxBitDepth: 24,
    maxSamplingRate: 96,
    hires: true,
  );
  static final _track = Track(id: '1', title: 'Neon Rain', artistName: 'Aurora Nights', trackNumber: 4, mediaNumber: 2, album: _album);

  @override
  void didUpdateWidget(_NamingEditor old) {
    super.didUpdateWidget(old);
    if (old.settings.template != widget.settings.template && _controller.text != widget.settings.template) {
      _controller.text = widget.settings.template;
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String _preview(String template) {
    final format = widget.settings.quality == 5 ? 'MP3' : 'FLAC';
    final ctx = NamingContext(track: _track, album: _album, format: format, qualityId: widget.settings.quality, multiDisc: _multiDisc);
    return buildRelativePath(template, ctx).join('  ›  ');
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final template = _controller.text;
    final unknown = unknownTokens(template);
    final presetIndex = kNamingPresets.indexWhere((p) => p.template == template);

    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      _LabeledDropdown<int>(
        label: 'Preset',
        value: presetIndex,
        items: {for (var i = 0; i < kNamingPresets.length; i++) i: kNamingPresets[i].label, -1: 'Custom…'},
        onChanged: (i) {
          if (i < 0) return;
          _controller.text = kNamingPresets[i].template;
          widget.onChange(kNamingPresets[i].template);
          setState(() {});
        },
      ),
      const SizedBox(height: 14),
      TextField(
        controller: _controller,
        onChanged: (v) {
          widget.onChange(v);
          setState(() {});
        },
        style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w500),
        decoration: InputDecoration(
          labelText: 'Template (use / for folders — the extension is added for you)',
          errorText: unknown.isEmpty ? null : 'Unknown: ${unknown.map((t) => '{$t}').join(', ')}',
        ),
      ),
      const SizedBox(height: 10),
      Wrap(spacing: 6, runSpacing: 6, children: [
        for (final t in kKnownTokens)
          ActionChip(
            label: Text('{$t}', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w500)),
            visualDensity: VisualDensity.compact,
            onPressed: () {
              final sel = _controller.selection;
              final text = _controller.text;
              final at = sel.isValid ? sel.end : text.length;
              final next = '${text.substring(0, at)}{$t}${text.substring(at)}';
              _controller.value = TextEditingValue(text: next, selection: TextSelection.collapsed(offset: at + t.length + 2));
              widget.onChange(next);
              setState(() {});
            },
          ),
      ]),
      const SizedBox(height: 14),
      Container(
        width: double.infinity,
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(color: cs.surfaceContainerHighest.withValues(alpha: 0.45), borderRadius: BorderRadius.circular(10), border: Border.all(color: cs.outline)),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            Text('Preview', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant, fontWeight: FontWeight.w600)),
            const Spacer(),
            Text('multi-disc album', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
            Switch(value: _multiDisc, onChanged: (v) => setState(() => _multiDisc = v)),
          ]),
          Text(_preview(template), style: const TextStyle(fontWeight: FontWeight.w600, height: 1.4)),
          const SizedBox(height: 4),
          Text(
            '${widget.settings.effectiveDownloadDir}…',
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
          ),
        ]),
      ),
      const SizedBox(height: 6),
      Text('Characters Windows doesn’t allow in names (\\ / : * ? " < > |) are replaced automatically.', style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant)),
    ]);
  }
}

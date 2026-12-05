import 'dart:io';

import 'package:shared_preferences/shared_preferences.dart';

import '../api/models.dart';

/// How to deal with a destination file that already exists.
enum OnExisting { skip, overwrite, keepBoth }

enum LyricsMode { off, embed, sidecar, both }

class NamingPreset {
  const NamingPreset(this.label, this.template);
  final String label;
  final String template;
}

/// `{...}` tokens are documented in naming.dart. The file extension is always appended.
const List<NamingPreset> kNamingPresets = [
  NamingPreset('Artist / Album / 01 - Title', '{artist}/{album}/{disc_prefix}{track} - {title}'),
  NamingPreset('Artist / Album (Year) / 01 - Title', '{artist}/{album} ({year})/{disc_prefix}{track} - {title}'),
  NamingPreset('Artist / Album [Quality] / 01 - Title', '{artist}/{album} [{quality}]/{disc_prefix}{track} - {title}'),
  NamingPreset('Artist - Album / 01 - Title', '{artist} - {album}/{disc_prefix}{track} - {title}'),
  NamingPreset('Artist / Album / Artist - Title', '{artist}/{album}/{track_artist} - {title}'),
  NamingPreset('Flat: Artist - Title', '{track_artist} - {title}'),
];

const String kDefaultTemplate = '{artist}/{album} ({year})/{disc_prefix}{track} - {title}';

String defaultDownloadDir() {
  final env = Platform.environment;
  final home = env['USERPROFILE'] ?? env['HOME'] ?? '.';
  final sep = Platform.pathSeparator;
  return '$home${sep}Music${sep}Arcod';
}

class AppSettings {
  const AppSettings({
    this.downloadDir = '',
    this.template = kDefaultTemplate,
    this.quality = 27,
    this.country = '',
    this.source = MusicSource.qobuz,
    this.themeName = 'dark',
    this.animatedBackground = true,
    this.lyricsMode = LyricsMode.embed,
    this.embedCover = true,
    this.saveCoverFile = true,
    this.onExisting = OnExisting.skip,
    this.parallelTracks = 2,
    this.hideExplicit = false,
  });

  /// Empty means "use the default Music/Arcod folder".
  final String downloadDir;
  final String template;

  /// Qobuz quality id: 5 = MP3 320, 6 = FLAC 16/44.1, 7 = FLAC up to 24/96, 27 = FLAC up to 24/192.
  final int quality;
  final String country;
  final MusicSource source;
  final String themeName;
  final bool animatedBackground;
  final LyricsMode lyricsMode;
  final bool embedCover;
  final bool saveCoverFile;
  final OnExisting onExisting;
  final int parallelTracks;
  final bool hideExplicit;

  String get effectiveDownloadDir => downloadDir.isEmpty ? defaultDownloadDir() : downloadDir;

  AppSettings copyWith({
    String? downloadDir,
    String? template,
    int? quality,
    String? country,
    MusicSource? source,
    String? themeName,
    bool? animatedBackground,
    LyricsMode? lyricsMode,
    bool? embedCover,
    bool? saveCoverFile,
    OnExisting? onExisting,
    int? parallelTracks,
    bool? hideExplicit,
  }) =>
      AppSettings(
        downloadDir: downloadDir ?? this.downloadDir,
        template: template ?? this.template,
        quality: quality ?? this.quality,
        country: country ?? this.country,
        source: source ?? this.source,
        themeName: themeName ?? this.themeName,
        animatedBackground: animatedBackground ?? this.animatedBackground,
        lyricsMode: lyricsMode ?? this.lyricsMode,
        embedCover: embedCover ?? this.embedCover,
        saveCoverFile: saveCoverFile ?? this.saveCoverFile,
        onExisting: onExisting ?? this.onExisting,
        parallelTracks: parallelTracks ?? this.parallelTracks,
        hideExplicit: hideExplicit ?? this.hideExplicit,
      );

  static AppSettings load(SharedPreferences p) {
    T pick<T>(List<T> values, String? name, T fallback) {
      for (final v in values) {
        if ((v as Enum).name == name) return v;
      }
      return fallback;
    }

    final quality = p.getInt('quality') ?? 27;
    return AppSettings(
      downloadDir: p.getString('downloadDir') ?? '',
      template: (p.getString('template') ?? '').isEmpty ? kDefaultTemplate : p.getString('template')!,
      quality: const [5, 6, 7, 27].contains(quality) ? quality : 27,
      country: p.getString('country') ?? '',
      source: pick(MusicSource.values, p.getString('source'), MusicSource.qobuz),
      themeName: p.getString('themeName') ?? 'dark',
      animatedBackground: p.getBool('animatedBackground') ?? true,
      lyricsMode: pick(LyricsMode.values, p.getString('lyricsMode'), LyricsMode.embed),
      embedCover: p.getBool('embedCover') ?? true,
      saveCoverFile: p.getBool('saveCoverFile') ?? true,
      onExisting: pick(OnExisting.values, p.getString('onExisting'), OnExisting.skip),
      parallelTracks: (p.getInt('parallelTracks') ?? 2).clamp(1, 4),
      hideExplicit: p.getBool('hideExplicit') ?? false,
    );
  }

  Future<void> save(SharedPreferences p) async {
    await p.setString('downloadDir', downloadDir);
    await p.setString('template', template);
    await p.setInt('quality', quality);
    await p.setString('country', country);
    await p.setString('source', source.name);
    await p.setString('themeName', themeName);
    await p.setBool('animatedBackground', animatedBackground);
    await p.setString('lyricsMode', lyricsMode.name);
    await p.setBool('embedCover', embedCover);
    await p.setBool('saveCoverFile', saveCoverFile);
    await p.setString('onExisting', onExisting.name);
    await p.setInt('parallelTracks', parallelTracks);
    await p.setBool('hideExplicit', hideExplicit);
  }
}

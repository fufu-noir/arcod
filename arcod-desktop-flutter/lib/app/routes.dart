import 'package:flutter/material.dart';

import '../core/api/models.dart';
import '../features/album_page.dart';
import '../features/artist_page.dart';
import '../features/downloads_page.dart';
import '../features/playlist_page.dart';
import '../features/search_page.dart';
import '../features/settings_page.dart';

abstract final class Routes {
  static const search = '/';
  static const downloads = '/downloads';
  static const settings = '/settings';
  static const album = '/album';
  static const artist = '/artist';
  static const playlist = '/playlist';
}

class AlbumArgs {
  const AlbumArgs(this.id, this.source, {this.preview, this.highlightTrackId});
  final String id;
  final MusicSource source;
  final Album? preview;
  final String? highlightTrackId;
}

class ArtistArgs {
  const ArtistArgs(this.id, this.source, {this.name = '', this.imageUrl});
  final String id;
  final MusicSource source;
  final String name;
  final String? imageUrl;
}

class PlaylistArgs {
  const PlaylistArgs(this.id);
  final String id;
}

Route<dynamic> onGenerateShellRoute(RouteSettings s) {
  Widget page;
  switch (s.name) {
    case Routes.downloads:
      page = const DownloadsPage();
    case Routes.settings:
      page = const SettingsPage();
    case Routes.album:
      page = AlbumPage(args: s.arguments! as AlbumArgs);
    case Routes.artist:
      page = ArtistPage(args: s.arguments! as ArtistArgs);
    case Routes.playlist:
      page = PlaylistPage(args: s.arguments! as PlaylistArgs);
    default:
      page = const SearchPage();
  }
  final isRoot = s.name == Routes.search || s.name == Routes.downloads || s.name == Routes.settings;
  return PageRouteBuilder<void>(
    settings: s,
    transitionDuration: const Duration(milliseconds: 220),
    reverseTransitionDuration: const Duration(milliseconds: 160),
    pageBuilder: (_, _, _) => page,
    transitionsBuilder: (_, anim, _, child) {
      final curved = CurvedAnimation(parent: anim, curve: Curves.easeOutCubic);
      return FadeTransition(
        opacity: curved,
        child: isRoot
            ? child
            : SlideTransition(position: Tween(begin: const Offset(0, 0.015), end: Offset.zero).animate(curved), child: child),
      );
    },
  );
}

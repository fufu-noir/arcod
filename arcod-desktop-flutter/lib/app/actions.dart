import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api/api_client.dart';
import '../core/api/models.dart';
import '../widgets/common.dart';
import 'providers.dart';
import 'routes.dart';

/// Shared UI actions so every screen queues downloads the same way.
class UiActions {
  UiActions(this.context, this.ref);
  final BuildContext context;
  final WidgetRef ref;

  void _seeQueue() => Navigator.of(context).pushNamedAndRemoveUntil(Routes.downloads, (r) => r.isFirst);

  Future<Album?> fullAlbum(Album preview) async {
    if (preview.tracks.isNotEmpty) return preview;
    try {
      return await ref.read(albumProvider((id: preview.id, source: preview.source)).future);
    } on ApiException catch (e) {
      if (context.mounted) toast(context, e.message, error: true);
      return null;
    }
  }

  Future<void> downloadAlbum(Album preview) async {
    final album = await fullAlbum(preview);
    if (album == null || !context.mounted) return;
    if (album.tracks.isEmpty) {
      toast(context, 'This release has no downloadable tracks.', error: true);
      return;
    }
    ref.read(downloadManagerProvider).enqueueAlbum(album);
    toast(context, 'Queued “${album.displayTitle}” (${album.tracks.length} tracks)', actionLabel: 'View', onAction: _seeQueue);
  }

  void downloadTracks(Album album, List<Track> tracks) {
    if (tracks.isEmpty) return;
    final manager = ref.read(downloadManagerProvider);
    if (tracks.length == 1) {
      manager.enqueueTrack(tracks.first.withAlbum(album));
      toast(context, 'Queued “${tracks.first.displayTitle}”', actionLabel: 'View', onAction: _seeQueue);
    } else {
      manager.enqueuePlaylist('${album.displayTitle} (selection)', [for (final t in tracks) t.withAlbum(album)]);
      toast(context, 'Queued ${tracks.length} tracks', actionLabel: 'View', onAction: _seeQueue);
    }
  }

  void downloadTrack(Track track) {
    ref.read(downloadManagerProvider).enqueueTrack(track);
    toast(context, 'Queued “${track.displayTitle}”', actionLabel: 'View', onAction: _seeQueue);
  }

  void openAlbum(Album a, {String? highlight}) =>
      Navigator.of(context).pushNamed(Routes.album, arguments: AlbumArgs(a.id, a.source, preview: a, highlightTrackId: highlight));

  void openArtist(String id, MusicSource source, {String name = '', String? imageUrl}) {
    if (id.isEmpty || id == '0') return;
    Navigator.of(context).pushNamed(Routes.artist, arguments: ArtistArgs(id, source, name: name, imageUrl: imageUrl));
  }
}

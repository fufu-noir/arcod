import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/api/api_client.dart';
import '../core/api/models.dart';
import '../core/auth/auth_backend.dart';
import '../core/config.dart';
import '../core/download/download_manager.dart';
import '../core/download/library_store.dart';
import '../core/settings/app_settings.dart';
import '../core/theme/palettes.dart';

// ───────────────────────── infrastructure (overridden in main) ─────────────────────────

final sharedPrefsProvider = Provider<SharedPreferences>((ref) => throw UnimplementedError('sharedPrefsProvider must be overridden'));
final libraryStoreProvider = Provider<LibraryStore>((ref) => throw UnimplementedError('libraryStoreProvider must be overridden'));
final authBackendProvider = Provider<AuthBackend>((ref) => throw UnimplementedError('authBackendProvider must be overridden'));

// ───────────────────────── settings ─────────────────────────

class SettingsNotifier extends Notifier<AppSettings> {
  @override
  AppSettings build() => AppSettings.load(ref.watch(sharedPrefsProvider));

  Future<void> update(AppSettings Function(AppSettings) change) async {
    state = change(state);
    await state.save(ref.read(sharedPrefsProvider));
  }
}

final settingsProvider = NotifierProvider<SettingsNotifier, AppSettings>(SettingsNotifier.new);

final paletteProvider = Provider<AppPalette>((ref) {
  final name = ref.watch(settingsProvider.select((s) => s.themeName));
  return kPalettes.firstWhere((p) => p.name == name, orElse: () => kPalettes[1]);
});

// ───────────────────────── auth ─────────────────────────

class SignedInNotifier extends Notifier<bool> {
  @override
  bool build() {
    final auth = ref.watch(authBackendProvider);
    final sub = auth.changes.listen((v) => state = v);
    ref.onDispose(sub.cancel);
    return auth.signedIn;
  }
}

final signedInProvider = NotifierProvider<SignedInNotifier, bool>(SignedInNotifier.new);

// ───────────────────────── API ─────────────────────────

final apiProvider = Provider<ArcodApi>((ref) {
  final auth = ref.watch(authBackendProvider);
  return ArcodApi(
    tokenProvider: ({bool forceRefresh = false}) => auth.accessToken(forceRefresh: forceRefresh),
    // Read lazily so changing the region applies to the next request without rebuilding.
    country: () => ref.read(settingsProvider).country,
  );
});

final audioDioProvider = Provider<Dio>((ref) => Dio(BaseOptions(
      connectTimeout: const Duration(seconds: 20),
      receiveTimeout: const Duration(seconds: 60),
      headers: {'User-Agent': kUserAgent},
    )));

final downloadManagerProvider = Provider<DownloadManager>((ref) {
  final manager = DownloadManager(
    api: ref.watch(apiProvider),
    audioDio: ref.watch(audioDioProvider),
    settings: () => ref.read(settingsProvider),
    library: ref.watch(libraryStoreProvider),
  );
  ref.onDispose(manager.dispose);
  return manager;
});

/// Public policy: kill switch, minimum version, Tidal availability. Fetched once per launch
/// (refresh with `ref.invalidate`).
final policyProvider = FutureProvider<DesktopPolicy>((ref) => ref.watch(apiProvider).policy());

/// Region codes offered by the website's catalogue (best-effort; empty hides the picker).
final countriesProvider = FutureProvider<List<String>>((ref) async {
  try {
    final res = await Dio().get<dynamic>('$kWebBase/api/get-countries',
        options: Options(headers: {'User-Agent': kUserAgent}, receiveTimeout: const Duration(seconds: 10)));
    final data = res.data;
    if (data is Map && data['data'] is List) {
      return (data['data'] as List).map((e) => e.toString().toUpperCase()).where((e) => e.length == 2).toList()..sort();
    }
  } catch (_) {}
  return const [];
});

// ───────────────────────── search ─────────────────────────

class SearchState {
  const SearchState({
    this.query = '',
    this.source = MusicSource.qobuz,
    this.albums = const [],
    this.tracks = const [],
    this.artists = const [],
    this.totals = const {'albums': 0, 'tracks': 0, 'artists': 0},
    this.loading = false,
    this.loadingMore = const {},
    this.error,
    this.searched = false,
    this.tab = 0,
    this.direct,
  });

  final String query;
  final MusicSource source;
  final List<Album> albums;
  final List<Track> tracks;
  final List<Artist> artists;
  final Map<String, int> totals;
  final bool loading;
  final Set<String> loadingMore;
  final String? error;
  final bool searched;
  final int tab;

  /// Set when the query was a pasted catalogue link that resolved to a single item.
  final Object? direct;

  SearchState copyWith({
    String? query,
    MusicSource? source,
    List<Album>? albums,
    List<Track>? tracks,
    List<Artist>? artists,
    Map<String, int>? totals,
    bool? loading,
    Set<String>? loadingMore,
    Object? error = _keep,
    bool? searched,
    int? tab,
  }) =>
      SearchState(
        query: query ?? this.query,
        source: source ?? this.source,
        albums: albums ?? this.albums,
        tracks: tracks ?? this.tracks,
        artists: artists ?? this.artists,
        totals: totals ?? this.totals,
        loading: loading ?? this.loading,
        loadingMore: loadingMore ?? this.loadingMore,
        error: identical(error, _keep) ? this.error : error as String?,
        searched: searched ?? this.searched,
        tab: tab ?? this.tab,
      );
}

const Object _keep = Object();

class SearchNotifier extends Notifier<SearchState> {
  int _generation = 0;

  @override
  SearchState build() => SearchState(source: ref.read(settingsProvider).source);

  void setTab(int tab) => state = state.copyWith(tab: tab);

  void setSource(MusicSource source) {
    state = state.copyWith(source: source);
    ref.read(settingsProvider.notifier).update((s) => s.copyWith(source: source));
    if (state.query.trim().isNotEmpty) search(state.query);
  }

  Future<void> search(String query) async {
    final q = query.trim();
    if (q.isEmpty) return;
    final gen = ++_generation;
    state = state.copyWith(query: q, loading: true, error: null, searched: true, albums: const [], tracks: const [], artists: const [], totals: const {'albums': 0, 'tracks': 0, 'artists': 0});
    try {
      final res = await ref.read(apiProvider).search(q, source: state.source, limit: 50);
      if (gen != _generation) return;
      state = state.copyWith(
        loading: false,
        albums: res.albums.items,
        tracks: res.tracks.items,
        artists: res.artists.items,
        totals: {'albums': res.albums.total, 'tracks': res.tracks.total, 'artists': res.artists.total},
        tab: _bestTab(res),
      );
    } on ApiException catch (e) {
      if (gen != _generation) return;
      state = state.copyWith(loading: false, error: e.message);
    }
  }

  int _bestTab(SearchResults r) {
    if (r.albums.items.isNotEmpty) return 0;
    if (r.tracks.items.isNotEmpty) return 1;
    if (r.artists.items.isNotEmpty) return 2;
    return 0;
  }

  /// Fetch the next page of one category (offset = number already loaded, like the website).
  Future<void> loadMore(String category) async {
    if (state.loading || state.loadingMore.contains(category)) return;
    final loaded = switch (category) { 'albums' => state.albums.length, 'tracks' => state.tracks.length, _ => state.artists.length };
    if (loaded >= (state.totals[category] ?? 0)) return;
    final gen = _generation;
    state = state.copyWith(loadingMore: {...state.loadingMore, category});
    try {
      final res = await ref.read(apiProvider).search(state.query, source: state.source, offset: loaded, limit: 50);
      if (gen != _generation) return;
      switch (category) {
        case 'albums':
          final known = state.albums.map((a) => a.id).toSet();
          final fresh = res.albums.items.where((a) => !known.contains(a.id)).toList();
          state = state.copyWith(albums: [...state.albums, ...fresh], totals: {...state.totals, 'albums': fresh.isEmpty ? state.albums.length : res.albums.total});
        case 'tracks':
          final known = state.tracks.map((a) => a.id).toSet();
          final fresh = res.tracks.items.where((a) => !known.contains(a.id)).toList();
          state = state.copyWith(tracks: [...state.tracks, ...fresh], totals: {...state.totals, 'tracks': fresh.isEmpty ? state.tracks.length : res.tracks.total});
        default:
          final known = state.artists.map((a) => a.id).toSet();
          final fresh = res.artists.items.where((a) => !known.contains(a.id)).toList();
          state = state.copyWith(artists: [...state.artists, ...fresh], totals: {...state.totals, 'artists': fresh.isEmpty ? state.artists.length : res.artists.total});
      }
    } on ApiException catch (e) {
      state = state.copyWith(error: e.message);
    } finally {
      if (gen == _generation) state = state.copyWith(loadingMore: {...state.loadingMore}..remove(category));
    }
  }
}

final searchProvider = NotifierProvider<SearchNotifier, SearchState>(SearchNotifier.new);

// ───────────────────────── details (cached per id) ─────────────────────────

typedef AlbumKey = ({String id, MusicSource source});

final albumProvider = FutureProvider.family<Album, AlbumKey>((ref, key) => ref.watch(apiProvider).album(key.id, source: key.source));

final artistProvider = FutureProvider.family<Artist, AlbumKey>((ref, key) => ref.watch(apiProvider).artist(key.id, source: key.source));

final playlistProvider = FutureProvider.family<Playlist, String>((ref, id) => ref.watch(apiProvider).playlist(id));

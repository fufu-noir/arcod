/// Compares dotted numeric versions ("0.2.10" > "0.2.9"). Missing parts count as 0 and any
/// pre-release suffix is ignored.
int compareVersions(String a, String b) {
  List<int> parse(String v) => v.split('-').first.split('.').map((p) => int.tryParse(p) ?? 0).toList();
  final x = parse(a);
  final y = parse(b);
  for (var i = 0; i < 3; i++) {
    final xi = i < x.length ? x[i] : 0;
    final yi = i < y.length ? y[i] : 0;
    if (xi != yi) return xi < yi ? -1 : 1;
  }
  return 0;
}

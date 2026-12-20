module history {
  import records.* from "./records"

  pure val verify = ("check", 0)
  pure val save = ("commit", 0)
  pure val events = [
    ("a", 1), verify, save, ("a", 2), verify, ("a", 1), verify,
    ("b", 2), verify, save, ("c", 1), verify, ("b", 0), verify, save,
    ("c", 0), verify, ("c", 1), ("a", 0), verify,
    ("a", 2), ("c", 0), verify
  ]
  var index: int
  var event: (str, int)
  var chosen: Set[Test]

  action begin = all {
    start(FILES.mapBy(_ => 0)),
    index' = 0,
    event' = ("init", events.length()),
    chosen' = Set(),
  }

  action replay = {
    val e = events.nth(index)
    all {
      index' = index + 1,
      event' = e,
      chosen' = if (e == verify) TESTS.filter(t => selected("digest", true, t, rec, base, work)) else Set(),
      if (e == verify) check("digest", false, true)
      else if (e == save) commit
      else write(e._1, e._2),
    }
  }
}

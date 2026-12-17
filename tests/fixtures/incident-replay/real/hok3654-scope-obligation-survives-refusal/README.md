# HOK-3654 scope obligation replay

Hand-authored incident replay, based on the HOK-3654 issue description and its cited incident evidence; it is not a production artifact dump. The incident recorded the legacy `review-scope` category on tool iteration 6, then tool iterations 7–9 were clean. The fixture preserves that sequence and records the historical obligation and malformed resolution attempt separately in `expected.json`, so the replay checks both the refusal-head ownership rule and rejection at the write seam while the clean final head passes.

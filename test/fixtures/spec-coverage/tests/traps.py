def test_real():
    pass


# BUNK-010 follows a test and is outside it.
@pytest.mark.skip(reason="not now")
def test_skipped():
    """BUNK-012"""


class Helper:
    # BUNK-016
    pass


def test_control():
    """BUNK-015"""

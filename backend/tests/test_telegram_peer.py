from app.utils.telegram_peer import extract_invite_hash, normalize_telethon_peer_identifier


def test_normalize_bare_digits_to_minus100():
    assert normalize_telethon_peer_identifier("1234567890") == "-1001234567890"


def test_extract_invite_hash_tme_plus():
    assert extract_invite_hash("https://t.me/+ExampleHashAbc123") == "ExampleHashAbc123"


def test_extract_invite_hash_joinchat():
    assert extract_invite_hash("https://t.me/joinchat/ExampleHashXyz") == "ExampleHashXyz"


def test_extract_invite_hash_bare_plus():
    assert extract_invite_hash("+ExampleHashBare1") == "ExampleHashBare1"


def test_extract_invite_hash_public_username_none():
    assert extract_invite_hash("https://t.me/somepublicchannel") is None

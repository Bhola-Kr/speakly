import Api, { API_BASE_URL } from '../src/api/api';

jest.mock('@react-native-firebase/auth', () => () => ({
  currentUser: { getIdToken: async () => 'test-token' },
}));

const fetchMock = jest.spyOn(globalThis, 'fetch');

function respond(status: number, body: object) {
  fetchMock.mockResolvedValueOnce({
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response);
}

afterEach(() => fetchMock.mockReset());
afterAll(() => fetchMock.mockRestore());

test('allows legacy calling when the API explicitly disables verified calls', async () => {
  respond(503, { success: false, message: 'Verified calls are unavailable' });

  await expect(Api.createVerifiedCall('call-id', 'host')).resolves.toBeNull();
});

test('uses verified credentials when verified calls are enabled', async () => {
  const credentials = {
    channelName: 'verified_call-id',
    callerRtcUid: 1,
    hostRtcUid: 2,
    rate: 5,
  };
  respond(200, credentials);

  await expect(Api.createVerifiedCall('call-id', 'host')).resolves.toEqual(
    credentials,
  );
});

test.each([
  [401, 'Sign in required'],
  [409, 'Insufficient wallet balance'],
  [503, 'Service unavailable'],
])('preserves call start errors (%i)', async (status, message) => {
  respond(status, { success: false, message });

  await expect(Api.createVerifiedCall('call-id', 'host')).rejects.toThrow(message);
});

test('requests legacy credentials for the individual call channel', async () => {
  const credentials = {
    appId: 'legacy-app',
    channelName: 'call_call-id',
    male: { uid: 1, token: 'caller-token' },
    female: { uid: 2, token: 'host-token' },
  };
  respond(200, credentials);

  await expect(
    Api.generateLegacyAgoraTokens(credentials.channelName),
  ).resolves.toEqual(credentials);
  expect(fetchMock).toHaveBeenCalledWith(
    `${API_BASE_URL}/generateAgoraToken`,
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ channelName: credentials.channelName }),
    }),
  );
});

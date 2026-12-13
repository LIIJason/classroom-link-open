let loading;
const widgets = new WeakMap();

function loadWidget(origin) {
  if (loading) return loading;
  loading = new Promise((resolve,reject) => {
    const script = document.createElement('script');
    const timer = setTimeout(fail, 12_000);
    function fail() {
      clearTimeout(timer);
      script.remove();
      reject(new Error('人机验证加载失败，请重试'));
    }
    script.src = origin + '/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => {
      clearTimeout(timer);
      if (window.turnstile) resolve(window.turnstile);
      else fail();
    };
    script.onerror = fail;
    document.head.append(script);
  }).catch(error => { loading = undefined; throw error; });
  return loading;
}

export function registrationVerificationToken(form) {
  return widgets.get(form)?.token;
}

export async function showRegistrationVerification(form, config) {
  const panel = form.querySelector('[data-registration-verification]');
  if (!form.isConnected || !panel) return;
  panel.hidden = false;
  const previous = widgets.get(form);
  if (previous) {
    previous.reset?.();
    return;
  }
  const status = panel.querySelector('[role=status]');
  const retry = panel.querySelector('button');
  const widget = panel.querySelector('[data-widget]');
  const state = { token: undefined, dispose: () => {} };
  widgets.set(form,state);
  status.textContent = '正在加载人机验证…';
  retry.hidden = true;
  try {
    const turnstile = await loadWidget(config.origin);
    if (!form.isConnected || widgets.get(form) !== state) return;
    const retryMessage = message => {
      state.token = undefined;
      status.textContent = message;
      retry.hidden = false;
    };
    status.textContent = '请完成人机验证后再提交注册。';
    const id = turnstile.render(widget,{
      sitekey: config.siteKey,
      action: config.action,
      size: 'flexible',
      retry: 'never',
      'response-field': false,
      callback(token) {
        state.token = token;
        retry.hidden = true;
        status.textContent = '验证完成，可以提交注册。';
      },
      'expired-callback': () => retryMessage('验证已过期，请重新验证。'),
      'error-callback': () => retryMessage('人机验证失败，请重试。'),
    });
    state.dispose = () => turnstile.remove(id);
    state.reset = () => {
      state.token = undefined;
      retry.hidden = true;
      status.textContent = '请完成人机验证后再提交注册。';
      turnstile.reset(id);
    };
    retry.onclick = state.reset;
  } catch {
    if (!form.isConnected || widgets.get(form) !== state) return;
    widgets.delete(form);
    status.textContent = '人机验证加载失败，请重试。';
    retry.hidden = false;
    retry.onclick = () => showRegistrationVerification(form,config);
  }
}

export function disposeRegistrationVerification(form) {
  widgets.get(form)?.dispose();
  widgets.delete(form);
}

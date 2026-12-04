"""API движка plume.

Волна 1 — read-only проекции (дефицит, карта остатков, экран изделия).
Волна 2 — записываемое ядро: форма комплектации (пайка = промоушн призрачной
строки в `KittingLine`, автосейв qty, закрытие/переоткрытие). Правила мутаций
живут в `engine.py`; вьюхи только разбирают запрос и маппят ошибки в 400.
Волна 3 — приход/УПД (рождение лотов, замок). Волна 4 — заказ (Purchase) +
связь `Receipt↔Purchase` + мост «дефицит → заказ».
"""
import json
from decimal import Decimal, InvalidOperation

from django.contrib.auth import (authenticate, get_user_model, login, logout,
                                update_session_auth_hash)
from django.core.exceptions import ValidationError
from django.db.models import Count, Exists, OuterRef
from django.http import FileResponse, HttpResponse
from django.shortcuts import get_object_or_404
from django.utils import timezone
from django.utils.http import content_disposition_header
from django.views.decorators.csrf import ensure_csrf_cookie
from rest_framework import status as http
from rest_framework.decorators import api_view, parser_classes, permission_classes
from rest_framework.parsers import JSONParser
from rest_framework.permissions import AllowAny
from rest_framework.response import Response

from . import engine, models

User = get_user_model()


def _dec(value):
    """Разобрать количество в Decimal (через str — без float-погрешности)."""
    if value is None or value == '':
        return None
    try:
        return Decimal(str(value))
    except (InvalidOperation, TypeError):
        return None


def _vat_data(data):
    value = data.get('vat')
    if value is not None and not isinstance(value, dict):
        raise ValidationError('Налоговые данные должны быть объектом.')
    return value


def _actor(request):
    """Автор документа — залогиненный пользователь.

    Волна 12: весь /api/ за `IsAuthenticated`, так что в мутационных вьюхах
    `request.user` всегда настоящий пользователь (fallback на суперюзера, живший
    до логин-экрана, убран). Авторство остаётся «на документах».
    """
    return request.user


def _resolve_author(d):
    """Автор из PATCH-тела (Ф2j): ключ `user_id` прислан → этот `User` (авторство
    правится на форме под замком); ключа нет → часовой `_UNSET` (не трогаем).
    `User.DoesNotExist` пробрасывается — ловит вызывающий (→ 400)."""
    if 'user_id' not in d:
        return engine._UNSET
    return User.objects.get(pk=d['user_id'])


def _resolve_project(d):
    """Проект-якорь из PATCH-тела (Ф2k #A): `project_id` прислан → этот `Project`;
    ключа нет → `_UNSET`. `Project.DoesNotExist` ловит вызывающий (→ 400)."""
    if 'project_id' not in d:
        return engine._UNSET
    return models.Project.objects.get(pk=d['project_id'])


def _resolve_item(d, key='target_id'):
    """Изделие-якорь из PATCH-тела (Ф2k #A): ключ прислан → `Item`; нет → `_UNSET`."""
    if key not in d:
        return engine._UNSET
    return models.Item.objects.get(pk=d[key])


def _code_kw(d):
    """kwargs `code`/`description` для правки шапки документа (волна 19, Ф10).
    `code` — часовой `_UNSET` (ключа нет → не трогаем; пустой → NULL в движке);
    `description` — `None` = не трогаем."""
    return {
        'code': d['code'] if 'code' in d else engine._UNSET,
        'description': d['description'] if 'description' in d else None,
    }


def _bad(exc):
    return Response({'detail': str(exc)}, status=http.HTTP_400_BAD_REQUEST)


def _anchor_project(data):
    """Проект-якорь ордера из тела запроса или фолбэком (Ф12e).

    «＋ Новый» шлёт пустое тело — рождение больше не спрашивает ничего заранее.
    Явный `project_id` (мост «дефицит → заказ», тесты, будущие сценарии) остаётся
    в силе и по-прежнему отбивается 400, если указан несуществующий проект."""
    if not data.get('project_id'):
        return engine.default_document_project()
    try:
        return models.Project.objects.get(pk=data['project_id'])
    except (models.Project.DoesNotExist, ValueError, TypeError):
        raise ValidationError('Неизвестный проект.')


def _resolve_contractor(data):
    """Контрагент для PATCH шапки — часовой `_UNSET`, если поле не прислали.

    Ф12e: тот же разбор нужен теперь и поставке (её поставщик задавался ТОЛЬКО в
    форме создания и в самой форме не правился — после Ф12e так поставку было бы
    не зафиксировать вовсе). Была копия у передачи; теперь одна на оба вида.
    Ф17: с ней же ходят заказ и закупка — контрагент теперь у всех трёх уровней, и
    разбор у них буквально один (у закупки была третья копия инлайном)."""
    if 'contractor_id' not in data:
        return engine._UNSET
    cid = data['contractor_id']
    return models.Counterparty.objects.get(pk=cid) if cid else None


def _resolve_location(data, key='location_id'):
    """Локация из PATCH-тела (волна 27, «Куда»): ключа нет → `_UNSET`; пусто → `None`
    (очистить черновику); иначе `Location`. Неизвестная — дружелюбным отказом."""
    if key not in data:
        return engine._UNSET
    if not data[key]:
        return None
    try:
        return models.Location.objects.get(pk=data[key])
    except (models.Location.DoesNotExist, ValueError, TypeError):
        raise ValidationError('Локация не найдена.')


def _optional_location(data, key='location_id'):
    """Место строки расхода из тела (волна 27, «выбор лота = выбор места»): не прислали
    → `None`, движок выведет место сам (`engine._line_location`)."""
    loc = _resolve_location(data, key)
    return None if loc is engine._UNSET else loc


def _optional_contractor(data):
    """Контрагент из тела запроса — необязательный (Ф12e).

    У поставки он обязателен к ФИКСАЦИИ (CHECK `doc_locked_receipt_has_contractor`),
    но не к рождению: подставлять «первого поставщика справочника» нельзя — это не
    пустота, а ложные данные, которые уедут в УПД незамеченными."""
    if not data.get('contractor_id'):
        return None
    try:
        return models.Counterparty.objects.get(pk=data['contractor_id'])
    except (models.Counterparty.DoesNotExist, ValueError, TypeError):
        raise ValidationError('Неизвестный контрагент.')


def _safe_filename(code):
    """`code` сущности → безопасное имя файла (без разделителей путей и мусора).

    Коды вводит человек («Нева ДЗЗ 1»), кириллица и пробелы — норма и остаются как есть;
    вырезаем только то, что ломает файловую систему или заголовок.
    """
    cleaned = ''.join(
        ch for ch in (code or '').strip()
        if ch not in '/\\:*?"<>|' and ch.isprintable())
    return cleaned.strip('. ')


_XLSX_TYPE = ('application/vnd.openxmlformats-officedocument'
              '.spreadsheetml.sheet')


def _xlsx_response(data, code, fallback, prefix=None):
    """xlsx-байты → HTTP-ответ с именем «{мы} {код} от {дата скачивания}.xlsx».

    Три части, каждая отвечает на свой вопрос получателя:

    - **наш код** (`our_organization().code`, например «Мы») — от кого файл. Стоит
      ПЕРВЫМ (правка Ивана 2026-08-10): у контрагента в папке лежат бумаги от десятка
      организаций, и сортировка по имени собирает наши вместе. Мы не настроены или у
      записи нет кода — часть просто не рисуется, как пустая строка шапки бланка;
    - **код сущности** — про что файл («Нева-1»);
    - **дата СКАЧИВАНИЯ** — когда это выгружено из Plume. Именно скачивания, а не
      документа: запрос заводят в начале месяца, а правят весь месяц, и на руках у обеих
      сторон оказывается стопка одноимённых файлов. Дата самого документа живёт внутри,
      в шапке. Формат ISO — файлы одной сущности сортируются по имени хронологически.

    `prefix` замещает первую часть (2026-09-15, план закупок): у документа, который
    никуда не уходит, «от кого» смысла не имеет, а вот ЧТО это за файл — имеет, и
    «План закупок ЛК-1 от 2026-09-15.xlsx» называет себя сам. Правило имени при этом
    одно на все выгрузки: что · про что · когда.

    Коды бывают кириллическими и с пробелами, поэтому заголовок собирает
    `content_disposition_header` (RFC 6266: ASCII-фолбэк + `filename*=UTF-8''…`), а не
    f-строка. Пустой `code` сущности (он nullable) → фолбэк по id.
    """
    us = engine.our_organization()
    lead = prefix if prefix is not None else (us.code if us else '')
    parts = [_safe_filename(lead),
             _safe_filename(code) or fallback,
             f'от {timezone.localdate().isoformat()}']
    resp = HttpResponse(data, content_type=_XLSX_TYPE)
    resp['Content-Disposition'] = content_disposition_header(
        as_attachment=True, filename=' '.join(p for p in parts if p) + '.xlsx')
    return resp


def _delete_order(doc):
    """DELETE складского ордера с единым friendly-guard (В13 Ф1b): draft — свободно;
    posted — «сперва расфиксировать»; `PROTECT` бережёт потраченные лоты. 204 при
    успехе, 400 с текстом — при отказе."""
    try:
        engine.delete_stock_document(doc)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(status=http.HTTP_204_NO_CONTENT)


def _friendly_delete(fn, obj):
    """DELETE справочной сущности (WAVE14 Ф2): единый friendly-guard движка (переводит
    `PROTECT`/домен в текст, а не 500) → 204 при успехе, 400 с текстом при отказе.
    Сестра `_delete_order` для не-ордеров (Изделие/Склад/Заказ/Закупка/Проект)."""
    try:
        fn(obj)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(status=http.HTTP_204_NO_CONTENT)


@api_view(['GET'])
@permission_classes([AllowAny])
def ping(request):
    return Response({'status': 'ok', 'app': 'plume'})


# --------------------------------------------------------------------------- #
#  Аутентификация (волна 12): вход/выход сессией + «кто я».
# --------------------------------------------------------------------------- #
def _user_payload(u):
    return {'id': u.id, 'username': u.username,
            'full_name': u.get_full_name() or u.username,
            'is_superuser': u.is_superuser}


@api_view(['GET'])
def users(request):
    """Список пользователей — пикер авторства шапки ордера (Ф2j). Активные,
    по человеческому имени; авторство правится на форме под замком."""
    rows = [_user_payload(u) for u in
            User.objects.filter(is_active=True).order_by('first_name', 'username')]
    return Response(rows)


@ensure_csrf_cookie
@api_view(['GET'])
@permission_classes([AllowAny])
def me(request):
    """Текущий пользователь (или 401). Заодно ставит CSRF-cookie — фронт зовёт
    этот эндпоинт на старте, чтобы получить токен до POST-логина/мутаций.

    Волна 21: сюда добавлена `theme` — тема применяется на первом же запросе старта,
    без второго round-trip (и заодно здесь профиль рождается лениво). В `_user_payload`
    её НЕТ намеренно: тот же словарь отдаёт `users()` — пикер авторства, и чужие
    настройки интерфейса ему знать неоткуда и незачем."""
    if not request.user.is_authenticated:
        return Response({'detail': 'not authenticated'},
                        status=http.HTTP_401_UNAUTHORIZED)
    return Response({**_user_payload(request.user),
                     'theme': engine.profile_of(request.user).theme})


@api_view(['POST'])
@permission_classes([AllowAny])
@parser_classes([JSONParser])          # пароль — сырой, без гигиены текста
def login_view(request):
    """Вход по логину/паролю → сессия. Пользователи заводятся в admin
    (внутренний инструмент, сам-регистрации нет)."""
    username = (request.data.get('username') or '').strip()
    password = request.data.get('password') or ''
    user = authenticate(request, username=username, password=password)
    if user is None:
        return Response({'detail': 'Неверный логин или пароль'},
                        status=http.HTTP_400_BAD_REQUEST)
    login(request, user)
    return Response(_user_payload(user))


@api_view(['POST'])
def logout_view(request):
    """Выход — гасит сессию (требует логина; CSRF форсится SessionAuth)."""
    logout(request)
    return Response(status=http.HTTP_204_NO_CONTENT)


@api_view(['GET', 'PATCH'])
def account(request):
    """Форма аккаунта (волна 21): ДНК Django + тема интерфейса + три ленты «своих».

    **Эндпойнт БЕЗ `pk` — и это не лаконичность, а гарантия.** Формы всех остальных
    сущностей адресуются по `pk`, и вопрос «а могу ли я открыть чужую» решался бы
    правами. Здесь объекта в URL нет вовсе: движок работает с `request.user`. Нет
    адреса — нет и подмены чужого профиля.

    PATCH частичный, как везде: имя / фамилия / почта — ДНК Django (`update_user`),
    тема и телефон — своя приставка (`set_theme` / `set_phone`, единственные входы). Фиксации у пользователя
    нет (он не документ), поэтому и `lock`-маршрутов у аккаунта не бывает.
    """
    if request.method == 'PATCH':
        d = request.data
        try:
            if {'first_name', 'last_name', 'email'} & set(d):
                engine.update_user(
                    request.user,
                    first_name=d.get('first_name'), last_name=d.get('last_name'),
                    email=d.get('email'))
            if 'theme' in d:
                engine.set_theme(request.user, d['theme'])
            if 'phone' in d:
                engine.set_phone(request.user, d['phone'])
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.user_form(request.user))


@api_view(['POST'])
@parser_classes([JSONParser])          # пароли — сырые, без гигиены текста
def account_password(request):
    """Смена пароля: `{current, new, repeat}` → 204 либо 400 с человеческим текстом.

    `update_session_auth_hash` — обязательная часть сценария: `set_password` меняет
    хэш, а сессия подписана им, и без обновления человек вылетел бы на логин сразу
    после успешной смены. Успех МОЛЧИТ (204, без тела): инфраструктуры уведомлений в
    продукте нет, и заводить её ради одного случая значит делать запас на будущее —
    молчание после успеха это та же культура, что автосейв.
    """
    d = request.data
    try:
        engine.change_password(request.user, d.get('current'), d.get('new'),
                               d.get('repeat'))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    update_session_auth_hash(request, request.user)
    return Response(status=http.HTTP_204_NO_CONTENT)


def _project_row(p, bom=None):
    return {'id': p.id, 'code': p.code, 'description': p.description, 'kind': p.kind,
            'locked': p.locked, 'health': engine.project_health(p, bom)}


def _project_detail_row(p):
    """Полный ряд проекта для формы (шапка под замком §6): + бюджет и дата начала."""
    return {**_project_row(p), 'budget': p.budget, 'started': p.started}


@api_view(['GET', 'PATCH', 'DELETE'])
def project_detail(request, pk):
    """Реквизиты проекта для шапки формы (GET) / правка под замком §6 (PATCH):
    код, название, бюджет, дата начала — частичный, только присланные поля.
    DELETE — удаление пустого проекта (WAVE14 Ф2): непустой уходит закрытием."""
    project = get_object_or_404(models.Project, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_project, project)
    if request.method == 'PATCH':
        d = request.data
        changes = {k: d[k] for k in ('code', 'description', 'started') if k in d}
        if 'budget' in d:
            changes['budget'] = _dec(d['budget'])
        try:
            engine.update_project(project, changes)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(_project_detail_row(project))


@api_view(['GET', 'POST'])
def projects(request):
    """Список проектов (дерево) / создание нового внешнего проекта (канон «＋ Новый»)."""
    if request.method == 'POST':
        d = request.data
        try:
            p = engine.create_project(
                d.get('code'), d.get('description'), budget=_dec(d.get('budget')),
                started=d.get('started') or None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(_project_row(p), status=http.HTTP_201_CREATED)

    # Один индекс BOM на весь список: приборы проектов делят подсборки.
    bom = engine.BomIndex()
    return Response([_project_row(p, bom) for p in models.Project.objects.all()])


def _location_row(loc):
    return {'id': loc.id, 'code': loc.code, 'description': loc.description,
            'central': bool(loc.central)}


@api_view(['GET', 'POST'])
def locations(request):
    """Справочник мест хранения: список / создание (В13 Ф3 — пикер перемещения;
    Ф4 — сущность «Склады»). POST заводит новое место (код уникален)."""
    if request.method == 'POST':
        d = request.data
        try:
            loc = engine.create_location(d.get('code'), d.get('description'))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(_location_row(loc), status=http.HTTP_201_CREATED)
    return Response([_location_row(loc) for loc in models.Location.objects.all()])


@api_view(['GET', 'PATCH', 'DELETE'])
def location_detail(request, pk):
    """Экран склада (В13 Ф4): ДНК + что на нём лежит. PATCH — правка кода/названия/вида
    под интерфейсным замком (мутабельная ДНК). DELETE — удаление пустого склада (WAVE14
    Ф2): склад с движениями бережём friendly-guard'ом."""
    loc = get_object_or_404(models.Location, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_location, loc)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_location(
                loc,
                code=d['code'] if 'code' in d else None,
                description=d['description'] if 'description' in d else None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.location_form(loc))


def _category_row(c):
    # Ф12e: у изделия-черновика категории может не быть вовсе (она обязательна к
    # фиксации, а не к рождению) — отдаём `null`, а не выдуманную запись.
    if c is None:
        return None
    return {'id': c.id, 'code': c.code, 'description': c.description, 'native': c.native}


def _item_row(i, used=None):
    # `id` — PK (для FK-ссылок/мутаций); `code` — бизнес-ключ (канон библиотеки,
    # бывш. `design_item_id`, Ф3b). Категория — вложенным объектом (свои
    # `code`+`description`; вложенность разводит два кода, коллизии ключей нет).
    # Три оси (Ф3a, волна 19): `native` (наше/покупное, бывш. `produced`), `synced`
    # (из библиотеки/руками), `locked` (фиксация). `synced ⟹ not native`.
    return {'id': i.id, 'code': i.code,
            'description': i.description, 'category': _category_row(i.category),
            'uom': i.uom, 'temperature': i.temperature, 'native': i.native,
            'synced': i.synced, 'locked': i.locked,
            # `used` — множество из `engine.used_item_ids()` у списка (один проход на
            # справочник); одиночная строка спрашивает поштучно.
            'used': i.id in used if used is not None else engine.item_is_used(i)}


@api_view(['GET'])
def categories(request):
    """Справочник категорий — пикер класса изделия в форме. Обе стороны разом
    (`native`), пикер берёт свою; правят справочник в админке (таб «Категории»
    экрана синхронизации снят 2026-10-15 вместе с классами по имени файла)."""
    return Response([_category_row(c) for c in models.Category.objects.all()])


@api_view(['GET'])
def fixation(request, entity, pk):
    """Окно перед фиксацией / расфиксацией (волна 23, Ф1): `?action=lock|unlock` →
    `{title, verb, lines, refusal}`. Последствия живыми числами и честный отказ
    (пробная фиксация с откатом) — `engine.fixation_preview`. `entity` — тот же
    сегмент URL, что у `…/lock/` (`purchases`, `receipts`, …)."""
    if entity not in engine.FIXATION_KINDS:
        return Response({'detail': 'Нет такой сущности.'}, status=http.HTTP_404_NOT_FOUND)
    model = engine.FIXATION_KINDS[entity][0]
    get_object_or_404(model, pk=pk)
    lock = request.query_params.get('action', 'lock') != 'unlock'
    return Response(engine.fixation_preview(entity, pk, lock))


@api_view(['POST'])
@parser_classes([JSONParser])          # вопрос к гигиене — о СЫРОМ тексте
def hygiene(request):
    """Гигиена текста поля до сохранения (2026-10-15): `{value, code}` →
    `{cleaned, dirty}`. Правило одно — `engine.clean_text`; поле формы показывает
    очищенный вариант с выбором «Принять / Перепишу сам», если `dirty`."""
    return Response(engine.text_hygiene(request.data.get('value'),
                                        code=bool(request.data.get('code'))))


@api_view(['GET', 'POST'])
def items(request):
    """Список изделий (дерево/карта) / создание нового изделия (канон «＋ Новое»)."""
    if request.method == 'POST':
        d = request.data
        try:
            i = engine.create_item(
                d.get('code'), d.get('description'),
                category_id=d.get('category_id'),
                uom=d.get('uom') or 'шт',
                temperature=d.get('temperature') or '',
                native=bool(d.get('native')),
                estimated_cost=_dec(d.get('estimated_cost')))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(_item_row(i), status=http.HTTP_201_CREATED)

    items_qs = models.Item.objects.select_related('category').all()
    used = engine.used_item_ids()
    return Response([_item_row(i, used) for i in items_qs])


@api_view(['GET'])
def project_deficit(request, pk):
    """Дефицит проекта (дашборд): тройной разбор ✓/●/▲, worst-of цвет."""
    project = get_object_or_404(models.Project, pk=pk)
    return Response(engine.project_deficit(project))


@api_view(['POST'])
def project_demands(request, pk):
    """Добавить прибор в потребность проекта (секция «Приборы»). Возвращает дефицит."""
    project = get_object_or_404(models.Project, pk=pk)
    d = request.data
    try:
        item = models.Item.objects.get(pk=d['target_item_id'])
        engine.add_project_demand(project, item, _dec(d.get('qty')))
    except (KeyError, models.Item.DoesNotExist) as e:
        return _bad(f'Нужны target_item_id и qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_deficit(project), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def project_demand_detail(request, pk):
    """Автосейв кол-ва приборов (PATCH) / удаление прибора из потребности (DELETE)."""
    demand = get_object_or_404(
        models.ProjectDemand.objects.select_related('project'), pk=pk)
    project = demand.project
    try:
        if request.method == 'DELETE':
            engine.remove_project_demand(demand)
        else:
            engine.update_project_demand(demand, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_deficit(project))


@api_view(['GET'])
def project_budget(request, pk):
    """Бюджет проекта (north-star окупаемости): потрачено/план/компас + себестоимость/экономия."""
    project = get_object_or_404(models.Project, pk=pk)
    return Response(engine.project_budget(project))


@api_view(['GET'])
def project_plan_xlsx(request, pk):
    """План закупок проекта в xlsx — вкладка «Потребность» в деньгах (attachment).

    Кнопка «Скачать» формы проекта (2026-09-15). Состав и правила счёта — в
    `engine.project_plan_xlsx`; здесь только имя файла: **«План закупок» + код проекта +
    дата скачивания** («План закупок ЛК-1 от 2026-09-15.xlsx»). Наш код в имени не
    участвует, в отличие от бланка поставщику: файл внутренний, «от кого» в нём не
    вопрос — вопрос «что это».
    """
    project = get_object_or_404(models.Project, pk=pk)
    return _xlsx_response(engine.project_plan_xlsx(project), project.code,
                          f'проект-{project.id}', prefix='План закупок')


def _item_detail_payload(item):
    """Проекция экрана изделия: свойства + окружение из связей (where-used, лоты)."""
    where_used = [
        {'parent_id': bl.parent_id, 'parent_code': bl.parent.code,
         'parent_description': bl.parent.description, 'qty': bl.qty,
         # оси родителя — под глиф строки (Ф3a: ровно один глиф по режиму)
         'parent_native': bl.parent.native, 'parent_synced': bl.parent.synced,
         'parent_locked': bl.parent.locked}
        for bl in item.used_in.select_related('parent')
    ]
    # Оценка строк состава (2026-10-20) — та же функция, что топ-3 блока «Деньги».
    costs = {r['id']: r for r in engine.bom_line_costs(item)}
    bom_lines = list(item.bom_lines.select_related('component', 'component__category'))
    bom = [
        {'id': bl.id, 'component_id': bl.component_id,
         'component_code': bl.component.code,
         'component_description': bl.component.description,
         'component_uom': bl.component.uom,
         # Категория компонента — под фильтр колонки «Компонент» (2026-08-10): состав
         # прибора читают классами («покажи только конденсаторы»). Плоско кодом, как
         # остальные `component_*` и как в проекциях документов (`engine.category_code`):
         # строка BOM самодостаточна, джойн по справочнику на клиенте не нужен.
         'component_category': engine.category_code(bl.component),
         'component_native': bl.component.native, 'component_synced': bl.component.synced,
         'component_locked': bl.component.locked,   # глиф строки по режиму (Ф3a)
         'qty': bl.qty,
         'cost': costs[bl.id]['cost'], 'cost_status': costs[bl.id]['cost_status'],
         'tree': costs[bl.id]['tree']}     # поддерево своего компонента (аккордеон)
        for bl in bom_lines
    ]
    # Ф15: партия черновика в этом табе ОСТАЁТСЯ (видно входящий поток: «10 едет, 0
    # принято»), но живости у неё нет — вью обязано отличать её от израсходованной,
    # поэтому отдаём замок origin-документа.
    lots = [
        {'id': lot.id, 'project_code': lot.project.code, 'origin': lot.origin_kind,
         'origin_locked': lot.origin.locked,
         'qty_born': lot.qty, 'live_qty': engine.lot_live_qty(lot),
         'cost': lot.cost, 'unit_cost': lot.unit_cost, 'lot_code': lot.code,
         'lot_description': lot.description}
        for lot in item.lots.select_related('project', 'origin')
    ]
    return {
        'id': item.id, 'code': item.code,
        'description': item.description, 'category': _category_row(item.category),
        'uom': item.uom, 'temperature': item.temperature, 'native': item.native,
        'synced': item.synced, 'locked': item.locked, 'used': engine.item_is_used(item),
        'estimated_cost': item.estimated_cost,
        'bom': bom, 'where_used': where_used, 'lots': lots,
        'bom_stock': engine.item_bom_stock(bom_lines) if item.native or bom else None,
        # 2026-10-20: где позиция в плане и в заказах (табы покупного изделия). У
        # производимого их не бывает — он рождается сборкой, а не закупкой.
        'procurements': [] if item.native else engine.item_procurements(item),
        'purchases': [] if item.native else engine.item_purchases(item),
        'movements': engine.item_movements(item),
        'money': engine.item_money(item),     # волна 26: блок «Деньги»
    }


# Строковые/булев поля, проходящие в `update_item` как есть (частичный PATCH).
# `category_id` → FK-справочник, `estimated_cost` — через `_dec` отдельно ниже.
# `synced` НЕ здесь: переключает только синк библиотеки, не ручной PATCH (Ф3a).
_ITEM_TEXT_FIELDS = ('code', 'description', 'uom', 'temperature',
                     'native', 'category_id')


@api_view(['GET', 'PATCH', 'DELETE'])
def item_detail(request, pk):
    """Экран изделия: свойства + окружение из связей (where-used, лоты) + карта.
    PATCH — правка свойств под замком формы (§6): частичный, только присланные поля.
    DELETE — удаление изделия из UI (WAVE14 Ф2) под тем же замком, friendly-guard."""
    item = get_object_or_404(models.Item, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_item, item)
    if request.method == 'PATCH':
        d = request.data
        changes = {k: d[k] for k in _ITEM_TEXT_FIELDS if k in d}
        if 'estimated_cost' in d:
            changes['estimated_cost'] = _dec(d['estimated_cost'])
        try:
            engine.update_item(item, changes)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(_item_detail_payload(item))


@api_view(['GET'])
def item_xlsx(request, pk):
    """Выгрузка изделия в xlsx — снимок его вкладок (attachment).

    `?scope=all` — все вкладки (кроме «Файлов»), иначе один лист «Состав»: два пункта
    меню кнопки «Скачать». Неизвестное значение трактуем как «только состав» —
    выгрузка не то место, где ругаться на опечатку в query.

    **Имя файла = `code` изделия + дата скачивания** — общее правило всех выгрузок
    продукта (`_xlsx_response`): ярлык сущности едет наружу вместе с файлом, а дата
    говорит, когда этот снимок сделан.
    """
    item = get_object_or_404(models.Item, pk=pk)
    scope = (engine.ITEM_XLSX_ALL if request.GET.get('scope') == engine.ITEM_XLSX_ALL
             else engine.ITEM_XLSX_BOM)
    return _xlsx_response(engine.item_xlsx(item, scope), item.code,
                          f'изделие-{item.id}')


@api_view(['POST'])
def item_bom(request, pk):
    """Добавить компонент в состав изделия (редактор BOM). Возвращает экран изделия."""
    parent = get_object_or_404(models.Item, pk=pk)
    d = request.data
    try:
        component = models.Item.objects.get(pk=d['component_id'])
        engine.add_bom_line(parent, component, _dec(d.get('qty')))
    except (KeyError, models.Item.DoesNotExist) as e:
        return _bad(f'Нужны component_id и qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(_item_detail_payload(parent), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def bom_line_detail(request, pk):
    """Автосейв кол-ва строки состава (PATCH) / удаление (DELETE)."""
    line = get_object_or_404(models.BomLine.objects.select_related('parent'), pk=pk)
    parent = line.parent
    try:
        if request.method == 'DELETE':
            engine.remove_bom_line(line)
        else:
            d = request.data
            engine.update_bom_line(
                line, qty=_dec(d['qty']) if 'qty' in d else None)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(_item_detail_payload(parent))


@api_view(['POST'])
def item_lock(request, pk):
    """Зафиксировать изделие (draft → posted): форма read-only, правки гейтятся.
    Волна 17 — по образцу `receipt_lock`.

    Ф12e: фиксация научилась ОТКАЗЫВАТЬ (категория обязательна к ней, а не к
    рождению) — без обёртки отказ уходил бы 500-й, а не строкой в форме."""
    item = get_object_or_404(models.Item, pk=pk)
    try:
        engine.lock_item(item)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(_item_detail_payload(item))


@api_view(['POST'])
def item_unlock(request, pk):
    """Расфиксировать изделие (posted → draft): снова редактируемо. Волна 17."""
    item = get_object_or_404(models.Item, pk=pk)
    engine.unlock_item(item)
    return Response(_item_detail_payload(item))


# --------------------------------------------------------------------------- #
#  Форма комплектации (волна 2 — записываемое ядро)
# --------------------------------------------------------------------------- #
_ORDER_HAS_FILES = Exists(models.Attachment.objects.filter(document_id=OuterRef("pk")))


def _kitting_row(k):
    """Строка списка комплектаций для дерева навигации."""
    return {
        'id': k.id, 'has_files': k.has_files, 'code': k.code, 'project_code': k.project.code,
        # Ф12e: прибор-цель выбирают в форме, у черновика его может не быть.
        'target_code': k.target_item.code if k.target_item_id else '',
        'target_description': (k.target_item.description
                               if k.target_item_id else ''),
        'qty': k.qty, 'locked': k.locked, 'date': k.date,
    }


@api_view(['GET', 'POST'])
def kittings(request):
    """Список комплектаций (дерево) / рождение новой по клику «＋ Новый» (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        target = None
        if d.get('target_item_id'):
            try:
                target = models.Item.objects.get(pk=d['target_item_id'])
            except (models.Item.DoesNotExist, ValueError, TypeError):
                return _bad('Неизвестный прибор-цель.')
        try:
            k = engine.create_kitting(
                _anchor_project(d), _actor(request),
                target_item=target, qty=d.get('qty') or (1 if target else None))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.kitting_form(k), status=http.HTTP_201_CREATED)

    rows = [_kitting_row(k) for k in models.Kitting.objects
            .select_related('project', 'target_item')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def kitting_detail(request, pk):
    """Форма комплектации: BOM 1 уровень, реальные + призрачные строки.
    PATCH — правка шапки (кол-во образцов / дата) прямо в форме. DELETE — удаление."""
    k = get_object_or_404(models.Kitting, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(k)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_kitting(
                k, qty=_dec(d['qty']) if 'qty' in d else None,
                date=d['date'] if 'date' in d else None, user=_resolve_author(d),
                project=_resolve_project(d), target_item=_resolve_item(d, 'target_id'),
                location=_resolve_location(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except models.Item.DoesNotExist:
            return _bad('Изделие не найдено.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(k))


@api_view(['POST'])
def kitting_lines(request, pk):
    """Пайка: промоушн призрачной строки в реальную `KittingLine`."""
    k = get_object_or_404(models.Kitting, pk=pk)
    d = request.data
    try:
        component = models.Item.objects.get(pk=d['component_id'])
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.add_kitting_line(k, component, lot, _dec(d.get('qty')),
                                location=_optional_location(d),
                                date=timezone.localdate())
    except (KeyError, models.Item.DoesNotExist, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны component_id, lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(k), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def kitting_line_detail(request, pk):
    """Автосейв количества пайки (PATCH) / удаление строки (DELETE)."""
    line = get_object_or_404(
        models.StockLine.objects.select_related('document', 'lot'),
        pk=pk, document__kind=models.StockDocument.Kind.KITTING)
    kitting = line.document
    try:
        if request.method == 'DELETE':
            engine.remove_kitting_line(line)
        else:
            engine.update_kitting_line(line, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(kitting))


@api_view(['POST', 'DELETE'])
def kitting_reservations(request, pk, component_id=None):
    kitting = get_object_or_404(models.Kitting, pk=pk)
    try:
        engine.set_kitting_reservation(kitting, component_id, release=request.method == 'DELETE')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(kitting))


@api_view(['POST'])
def kitting_lock(request, pk):
    """Закрыть комплектацию — рождается лот-прибор (`+RECEIPT`)."""
    k = get_object_or_404(models.Kitting, pk=pk)
    try:
        engine.lock_kitting(k)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(k))


@api_view(['POST'])
def kitting_unlock(request, pk):
    """Переоткрыть комплектацию (мягкий замок, guard по потомкам)."""
    k = get_object_or_404(models.Kitting, pk=pk)
    try:
        engine.unlock_kitting(k)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.kitting_form(k))


# --------------------------------------------------------------------------- #
#  Приход / УПД (волна 3 — записываемое ядро) + справочник поставщиков
# --------------------------------------------------------------------------- #
def _counterparty_row(c):
    """Строка справочника: ДНК + СТОРОНЫ ПО ФАКТАМ (Ф3, вместо снесённых ролей-флагов).

    `has_supply`/`has_shipment` приходят аннотацией `engine.counterparty_sides`; у
    только что рождённого контрагента (ответ POST — не из аннотированной выборки)
    фактов нет по определению, поэтому фолбэк `False` честен.
    """
    return {'id': c.id, 'code': c.code, 'description': c.description, 'inn': c.inn,
            'has_supply': getattr(c, 'has_supply', False),
            'has_shipment': getattr(c, 'has_shipment', False)}


@api_view(['GET', 'POST'])
def counterparties(request):
    """Контрагенты (список режима и пикеров) + рождение.

    GET отдаёт **весь** справочник со сторонами-фактами. Фильтра `?role=` больше нет
    (Ф3): пикер, сужавший список по флагу, прятал нужную запись, а причина («роль не
    та») с места ошибки не читалась. Теперь список один, а «свои» для этого вида
    ордера вью поднимает наверх сортировкой по `has_supply`/`has_shipment`.

    Волна 20 — два входа рождения в одной вьюхе:
    — «＋ Новый контрагент» режима шлёт **пустое тело** (Ф12e) → всё фолбэком, включая
      код («Контрагент 12»);
    — «Завести "X"» из пикера шлёт имя → оно ложится и в `description`, и в `code`:
      человек напечатал ровно тот короткий ярлык, которым потом ищет
      ([[code-identity-principle]]), а развернуть его до юридического имени можно на
      форме. Явный `code` в теле сильнее этого правила.
    """
    if request.method == 'POST':
        d = request.data
        description = (d.get('description') or '').strip()
        try:
            c = engine.create_counterparty(
                code=(d.get('code') or '').strip() or description,
                description=description, inn=(d.get('inn') or '').strip(),
                website=d.get('website') or '', contact_person=d.get('contact_person') or '')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(_counterparty_row(c), status=http.HTTP_201_CREATED)
    qs = engine.counterparty_sides(models.Counterparty.objects.all())
    return Response([_counterparty_row(c) for c in qs])


@api_view(['GET', 'PATCH', 'DELETE'])
def counterparty_detail(request, pk):
    """Форма контрагента (волна 20): ДНК + два интеграла сторон + четыре списка.
    PATCH — правка кода/описания/ИНН под интерфейсным замком (роли снесены, Ф3).
    DELETE — удаление (friendly-guard движка; поставки/передачи/заказы держат наглухо)."""
    c = get_object_or_404(models.Counterparty, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_counterparty, c)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_counterparty(
                c, code=d['code'] if 'code' in d else engine._UNSET,
                description=d['description'] if 'description' in d else None,
                inn=d.get('inn'), website=d.get('website'), contact_person=d.get('contact_person'))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.counterparty_form(c))


def _receipt_row(r):
    """Строка списка поставок для дерева навигации.

    Ф12e: поставщика у черновика может не быть (он обязателен к фиксации) — та же
    терпимость, что у `_kitting_row` и `receipt_form`."""
    return {
        'id': r.id, 'has_files': r.has_files, 'code': r.code, 'number': r.number, 'date': r.date,
        'contractor_name': (r.contractor.description if r.contractor_id else ''),
        'project_code': r.project.code,
        'locked': r.locked, 'lines': r.lots.count(),
    }


@api_view(['GET', 'POST'])
def receipts(request):
    """Список поставок (дерево) / рождение новой по клику «＋ Новый» (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            r = engine.create_receipt(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None,
                contractor=_optional_contractor(d))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.receipt_form(r), status=http.HTTP_201_CREATED)

    rows = [_receipt_row(r) for r in models.Receipt.objects
            .select_related('contractor', 'project')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def receipt_detail(request, pk):
    """Форма поставки: строки-лоты УПД + живой остаток + сумма.
    PATCH — правка шапки (№ УПД / дата / поставщик) прямо в форме. DELETE — удаление."""
    r = get_object_or_404(models.Receipt, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(r)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_receipt(
                r, vat_data=_vat_data(d), number=d['number'] if 'number' in d else None,
                contractor=_resolve_contractor(d),
                date=d['date'] if 'date' in d else None, user=_resolve_author(d),
                project=_resolve_project(d), location=_resolve_location(d),
                **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except models.Counterparty.DoesNotExist:
            return _bad('Контрагент не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r))


@api_view(['POST'])
def receipt_lots(request, pk):
    """Добавить строку УПД — рождается партия (`+RECEIPT`)."""
    r = get_object_or_404(models.Receipt, pk=pk)
    d = request.data
    try:
        item = models.Item.objects.get(pk=d['item_id'])
        engine.add_receipt_lot(
            r, item, _dec(d.get('qty')),
            cost=_dec(d.get('cost')) or engine.ZERO,
            lot_description=d.get('lot_description') or '',
            lot_code=d.get('lot_code') or '', vat_data=_vat_data(d))
    except (KeyError, models.Item.DoesNotExist) as e:
        return _bad(f'Нужны item_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def receipt_lot_detail(request, pk):
    """Автосейв строки УПД (PATCH) / удаление строки (DELETE)."""
    lot = get_object_or_404(
        models.Lot.objects.select_related('origin', 'item'), pk=pk)
    if lot.origin.kind != models.StockDocument.Kind.RECEIPT:
        return _bad('Партия не из прихода — правка через её origin-документ.')
    receipt = lot.origin
    try:
        if request.method == 'DELETE':
            engine.remove_receipt_lot(lot)
        else:
            d = request.data
            engine.update_receipt_lot(
                lot,
                qty=_dec(d['qty']) if 'qty' in d else None,
                cost=_dec(d['cost']) if 'cost' in d else None,
                lot_description=d['lot_description'] if 'lot_description' in d else None,
                lot_code=d['lot_code'] if 'lot_code' in d else None, vat_data=_vat_data(d))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(receipt))


@api_view(['POST'])
def receipt_lock(request, pk):
    """Поставить замок «сверено со сканом» (форма read-only)."""
    r = get_object_or_404(models.Receipt, pk=pk)
    try:
        engine.lock_receipt(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r))


@api_view(['POST'])
def receipt_unlock(request, pk):
    """Снять замок — снова разрешить правку."""
    r = get_object_or_404(models.Receipt, pk=pk)
    try:
        engine.unlock_receipt(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r))


@api_view(['POST'])
def receipt_requisition(request, pk):
    receipt = get_object_or_404(models.Receipt, pk=pk)
    try:
        requisition = engine.create_requisition_from_receipt(receipt, _actor(request))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.requisition_form(requisition), status=http.HTTP_201_CREATED)


@api_view(['POST'])
def receipt_link(request, pk):
    """Связать приход с заказом (закрытие строк заказа) или отвязать (purchase_id=null)."""
    r = get_object_or_404(models.Receipt, pk=pk)
    pid = request.data.get('purchase_id')
    try:
        purchase = models.Purchase.objects.get(pk=pid) if pid else None
        engine.set_receipt_purchase(r, purchase)
    except models.Purchase.DoesNotExist:
        return _bad('Заказ не найден.')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r))


# --------------------------------------------------------------------------- #
#  Заказ / Purchase (волна 4 — записываемое ядро) + мост «дефицит → заказ»
# --------------------------------------------------------------------------- #
def _purchase_row(p, coverage):
    """Строка списка заказов для дерева навигации (`coverage` — `purchases_coverage`,
    `line_count`/`file_count` — аннотации выборки).

    `files` — число вложений (2026-10-20, решение Ивана): файл у заказа — подтверждение
    из оффлайна (счёт, договор с ценами). Зафиксированный заказ без файлов — обязательство,
    которое ещё нечем подтвердить; знак выбирает вью ([[engine-view-seam]])."""
    return {
        'id': p.id, 'code': p.code, 'description': p.description,
        'project_code': p.project.code, 'locked': p.locked,
        'date': p.date, 'lines': p.line_count, 'files': p.file_count,
        'coverage': coverage[p.id],
    }


@api_view(['GET'])
def purchases(request):
    """Список заказов (дерево). Рождения здесь нет (волна 24): заказ рождается только
    из закупки — `POST /procurements/<pk>/purchases/`."""
    purchases_ = list(models.Purchase.objects.select_related('procurement__project')
                      .annotate(line_count=Count('lines', distinct=True),
                                file_count=Count('attachments', distinct=True))
                      .order_by('-id'))
    coverage = engine.purchases_coverage(purchases_)
    return Response([_purchase_row(p, coverage) for p in purchases_])


@api_view(['GET', 'PATCH', 'DELETE'])
def purchase_detail(request, pk):
    """Форма заказа: строки (заказано/поступило/остаток) + связанные приходы.
    PATCH — правка шапки (дата / примечание) прямо в форме.
    DELETE — удаление заказа (WAVE14 Ф2) под замком; friendly-guard (приход/отправка)."""
    p = get_object_or_404(models.Purchase, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_purchase, p)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_purchase(
                p, vat_data=_vat_data(d), date=d['date'] if 'date' in d else None,
                code=d['code'] if 'code' in d else engine._UNSET,
                description=d['description'] if 'description' in d else None,
                user=_resolve_author(d),
                contractor=_resolve_contractor(d),
                procurement=(models.Procurement.objects.get(pk=d['procurement_id'])
                             if 'procurement_id' in d else engine._UNSET))
        except models.Procurement.DoesNotExist:
            return _bad('Закупка не найдена.')
        except models.Counterparty.DoesNotExist:
            return _bad('Контрагент не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.purchase_form(p))


@api_view(['POST'])
def purchase_lines(request, pk):
    """Добавить строку заказа (только в черновике)."""
    p = get_object_or_404(models.Purchase, pk=pk)
    d = request.data
    try:
        item = models.Item.objects.get(pk=d['item_id'])
        engine.add_purchase_line(p, item, _dec(d.get('qty')), price=_dec(d.get('price')),
                                 vat_data=_vat_data(d))
    except (KeyError, models.Item.DoesNotExist) as e:
        return _bad(f'Нужны item_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.purchase_form(p), status=http.HTTP_201_CREATED)


@api_view(['GET'])
def purchase_candidates(request, pk):
    """Позиции закупки, которые заказ может взять строкой-призраком (волна 24):
    строки плана с остатком > 0, которых в заказе ещё нет."""
    p = get_object_or_404(models.Purchase, pk=pk)
    return Response(engine.purchase_candidates(p))


@api_view(['PATCH', 'DELETE'])
def purchase_line_detail(request, pk):
    """Автосейв строки заказа (PATCH: `qty` и/или `price` — цена всей строки по счёту,
    волна 24; `price: null` стирает цену) / удаление строки (DELETE)."""
    line = get_object_or_404(
        models.PurchaseLine.objects.select_related('purchase'), pk=pk)
    purchase = line.purchase
    try:
        if request.method == 'DELETE':
            engine.remove_purchase_line(line)
        else:
            d = request.data
            engine.update_purchase_line(
                line,
                qty=_dec(d.get('qty')) if 'qty' in d else engine._UNSET,
                price=_dec(d.get('price')) if 'price' in d else engine._UNSET,
                vat_data=_vat_data(d))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.purchase_form(purchase))


def _purchase_transition(request, pk, fn):
    """Общий обработчик перехода замка заказа (post/unpost)."""
    p = get_object_or_404(models.Purchase, pk=pk)
    try:
        fn(p)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.purchase_form(p))


@api_view(['POST'])
def purchase_lock(request, pk):
    """Утвердить заказ (draft → posted) — мягкий замок, счёт в «заказано»."""
    return _purchase_transition(request, pk, engine.lock_purchase)


@api_view(['POST'])
def purchase_unlock(request, pk):
    """Вернуть заказ в черновик (posted → draft)."""
    return _purchase_transition(request, pk, engine.unlock_purchase)


@api_view(['POST'])
def purchase_receipt(request, pk):
    """Создать черновик поставки с остатком выбранных позиций и вернуть его форму."""
    p = get_object_or_404(models.Purchase, pk=pk)
    d = request.data
    item_ids = None
    if 'item_ids' in d:
        item_ids = d['item_ids']
        if not isinstance(item_ids, list) or any(type(i) is not int or i <= 0 for i in item_ids):
            return _bad('item_ids — список id изделий.')
    try:
        r = engine.create_receipt_from_purchase(
            p, _actor(request), number=(d.get('number') or '').strip(),
            date=d.get('date') or None, item_ids=item_ids)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.receipt_form(r), status=http.HTTP_201_CREATED)


@api_view(['GET'])
def project_supply(request, pk):
    """Закупочный контур проекта — заказы и поставки одним ответом (табы формы)."""
    project = get_object_or_404(models.Project, pk=pk)
    return Response(engine.project_supply(project))


@api_view(['GET'])
def project_purchases(request, pk):
    """Заказы проекта — пикер связи прихода с заказом (волна 19, Ф1: отсева по
    статусу нет, отменённых не существует — отмена = удаление)."""
    project = get_object_or_404(models.Project, pk=pk)
    purchases_ = list(models.Purchase.objects.filter(procurement__project=project)
                      .annotate(file_count=Count('attachments')).order_by('-id'))
    coverage = engine.purchases_coverage(purchases_)        # печать: закрыт ли поставками
    rows = [
        {'id': p.id, 'locked': p.locked, 'date': p.date, 'files': p.file_count,
         'coverage': coverage[p.id],
         'code': p.code, 'description': p.description, 'lines': p.lines.count()}
        for p in purchases_
    ]
    return Response(rows)


# --------------------------------------------------------------------------- #
#  Передача / Transfer (волна 5 — записываемое ядро): отгрузка заказчику
# --------------------------------------------------------------------------- #
def _transfer_row(t):
    """Строка списка передач для дерева навигации."""
    return {
        'id': t.id, 'has_files': t.has_files, 'code': t.code, 'number': t.number, 'date': t.date,
        'project_code': t.project.code, 'locked': t.locked,
        'lines': t.lines.count(),
    }


@api_view(['GET', 'POST'])
def transfers(request):
    """Список передач (дерево) / рождение новой накладной по клику (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            t = engine.create_transfer(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None, contractor=_optional_contractor(d))
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.transfer_form(t), status=http.HTTP_201_CREATED)

    rows = [_transfer_row(t) for t in models.Transfer.objects
            .select_related('project', 'contractor')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def transfer_detail(request, pk):
    """Форма передачи: строки-лоты накладной + живой остаток источника + итог.
    PATCH — правка шапки (№ накладной / дата) прямо в форме. DELETE — удаление."""
    t = get_object_or_404(models.Transfer, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(t)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_transfer(
                t, number=d['number'] if 'number' in d else None,
                contractor=_resolve_contractor(d),
                date=d['date'] if 'date' in d else None,
                user=_resolve_author(d), project=_resolve_project(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except models.Counterparty.DoesNotExist:
            return _bad('Контрагент не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.transfer_form(t))


@api_view(['POST'])
def transfer_lines(request, pk):
    """Добавить строку передачи — отгрузка партии заказчику (`−ISSUE`)."""
    t = get_object_or_404(models.Transfer, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.add_transfer_line(t, lot, _dec(d.get('qty')),
                                 display_name=d.get('display_name') or '',
                                 location=_optional_location(d))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.transfer_form(t), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def transfer_line_detail(request, pk):
    """Автосейв строки передачи (кол-во/имя) (PATCH) / удаление строки (DELETE)."""
    line = get_object_or_404(
        models.StockLine.objects.select_related('document', 'lot'),
        pk=pk, document__kind=models.StockDocument.Kind.TRANSFER)
    transfer = line.document
    try:
        if request.method == 'DELETE':
            engine.remove_transfer_line(line)
        else:
            d = request.data
            engine.update_transfer_line(
                line,
                qty=_dec(d['qty']) if 'qty' in d else None,
                display_name=d['display_name'] if 'display_name' in d else None)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.transfer_form(transfer))


@api_view(['POST'])
def transfer_lock(request, pk):
    """Поставить замок «отгружено» — накладная read-only."""
    t = get_object_or_404(models.Transfer, pk=pk)
    try:
        engine.lock_transfer(t)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.transfer_form(t))


@api_view(['POST'])
def transfer_unlock(request, pk):
    """Снять замок — снова разрешить правку накладной."""
    t = get_object_or_404(models.Transfer, pk=pk)
    engine.unlock_transfer(t)
    return Response(engine.transfer_form(t))


@api_view(['GET'])
def project_available_lots(request, pk):
    """Лоты проекта с остатком > 0 — пикер строки передачи/списания."""
    project = get_object_or_404(models.Project, pk=pk)
    return Response(engine.project_available_lots(project))


# --------------------------------------------------------------------------- #
#  Перемещение / Relocation (В13 Ф3): ход лота между местами хранения.
#  Ход = пара знаковых строк (−q@источник, +q@приёмник), ключ хода — лот.
# --------------------------------------------------------------------------- #
def _relocation_row(r):
    """Строка списка перемещений для смешанного дерева ордеров."""
    return {
        'id': r.id, 'has_files': r.has_files, 'code': r.code, 'number': r.number, 'date': r.date,
        'project_code': r.project.code, 'locked': r.locked,
        'lines': r.lines.count(),
    }


@api_view(['GET', 'POST'])
def relocations(request):
    """Список перемещений (дерево) / рождение нового по клику (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            r = engine.create_relocation(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.relocation_form(r), status=http.HTTP_201_CREATED)

    rows = [_relocation_row(r) for r in models.Relocation.objects
            .select_related('project')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def relocation_detail(request, pk):
    """Форма перемещения: ходы (лот, откуда→куда, кол-во) + остатки по местам.
    PATCH — правка шапки (№ / дата / автор / проект-якорь). DELETE — удаление."""
    r = get_object_or_404(models.Relocation, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(r)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_relocation(
                r, number=d['number'] if 'number' in d else None,
                date=d['date'] if 'date' in d else None,
                user=_resolve_author(d), project=_resolve_project(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.relocation_form(r))


@api_view(['POST'])
def relocation_lines(request, pk):
    """Добавить ход перемещения — лот из места-источника в место-приёмник."""
    r = get_object_or_404(models.Relocation, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        frm = models.Location.objects.get(pk=d['from_location_id'])
        to = models.Location.objects.get(pk=d['to_location_id'])
        engine.add_relocation_line(r, lot, _dec(d.get('qty')), frm, to)
    except (KeyError, models.Lot.DoesNotExist,
            models.Location.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty, from_location_id, to_location_id ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.relocation_form(r), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def relocation_line_detail(request, pk, lot_pk):
    """Автосейв хода (кол-во/места) (PATCH) / удаление хода (DELETE). Ключ хода — лот."""
    r = get_object_or_404(models.Relocation, pk=pk)
    lot = get_object_or_404(models.Lot, pk=lot_pk)
    try:
        if request.method == 'DELETE':
            engine.remove_relocation_line(r, lot)
        else:
            d = request.data
            frm = (models.Location.objects.get(pk=d['from_location_id'])
                   if d.get('from_location_id') else None)
            to = (models.Location.objects.get(pk=d['to_location_id'])
                  if d.get('to_location_id') else None)
            engine.update_relocation_line(
                r, lot, qty=_dec(d['qty']) if 'qty' in d else None,
                from_location=frm, to_location=to)
    except models.Location.DoesNotExist:
        return _bad('Место хранения не найдено.')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.relocation_form(r))


@api_view(['POST'])
def relocation_lock(request, pk):
    """Провести перемещение — форма read-only (мягкий замок)."""
    r = get_object_or_404(models.Relocation, pk=pk)
    try:
        engine.lock_relocation(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.relocation_form(r))


@api_view(['POST'])
def relocation_unlock(request, pk):
    """Снять замок перемещения — снова разрешить правку."""
    r = get_object_or_404(models.Relocation, pk=pk)
    engine.unlock_relocation(r)
    return Response(engine.relocation_form(r))


@api_view(['GET'])
def relocation_source_lots(request, pk):
    """Лоты проекта перемещения с остатком > 0 (с разбивкой по местам) — пикер хода."""
    r = get_object_or_404(models.Relocation, pk=pk)
    return Response(engine.relocation_source_lots(r.project))


# --------------------------------------------------------------------------- #
#  Склад и форма лота (волна 27)
# --------------------------------------------------------------------------- #
@api_view(['GET'])
def stock(request):
    """Список режима «Склад»: партии с местами и флагами (фильтры — на клиенте)."""
    return Response(engine.stock_lots())


@api_view(['GET'])
def stock_lot(request, pk):
    """Форма лота — только чтение (идентичность правится в origin-ордере)."""
    lot = get_object_or_404(models.Lot.objects.select_related(
        'item', 'project', 'origin', 'predecessor__item'), pk=pk)
    return Response(engine.lot_form(lot))


# --------------------------------------------------------------------------- #
#  Требование / Requisition (волна 27): официальная выдача Центральный → «Куда».
#  Строка = пара знаковых строк (−q@Центральный, +q@«Куда»), ключ строки — лот.
# --------------------------------------------------------------------------- #
def _requisition_row(r):
    """Строка списка требований для смешанного дерева ордеров."""
    return {
        'id': r.id, 'has_files': r.has_files, 'code': r.code, 'number': r.number, 'date': r.date,
        'project_code': r.project.code, 'locked': r.locked,
        'location_code': r.location.code if r.location_id else '',
        'lines': r.lines.filter(qty__lt=0).count(),
    }


@api_view(['GET', 'POST'])
def requisitions(request):
    """Список требований (дерево) / рождение нового по клику."""
    if request.method == 'POST':
        d = request.data
        try:
            r = engine.create_requisition(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.requisition_form(r), status=http.HTTP_201_CREATED)
    rows = [_requisition_row(r) for r in models.Requisition.objects
            .select_related('project', 'location')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def requisition_detail(request, pk):
    """Форма требования. PATCH — шапка (№ / дата / «Куда» / автор / проект). DELETE —
    удаление черновика."""
    r = get_object_or_404(models.Requisition, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(r)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_requisition(
                r, number=d['number'] if 'number' in d else None,
                date=d['date'] if 'date' in d else None,
                user=_resolve_author(d), project=_resolve_project(d),
                location=_resolve_location(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.requisition_form(r))


@api_view(['POST'])
def requisition_lines(request, pk):
    """Добавить строку требования — лот с Центрального в «Куда»."""
    r = get_object_or_404(models.Requisition, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.add_requisition_line(r, lot, _dec(d.get('qty')))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.requisition_form(r), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def requisition_line_detail(request, pk, lot_pk):
    """Автосейв кол-ва строки (PATCH) / удаление строки (DELETE). Ключ строки — лот."""
    r = get_object_or_404(models.Requisition, pk=pk)
    lot = get_object_or_404(models.Lot, pk=lot_pk)
    try:
        if request.method == 'DELETE':
            engine.remove_requisition_line(r, lot)
        else:
            engine.update_requisition_line(r, lot, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.requisition_form(r))


@api_view(['POST'])
def requisition_lock(request, pk):
    """Зафиксировать требование — выдача видна складу (мягкий замок)."""
    r = get_object_or_404(models.Requisition, pk=pk)
    try:
        engine.lock_requisition(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.requisition_form(r))


@api_view(['POST'])
def requisition_unlock(request, pk):
    """Снять замок требования — снова разрешить правку."""
    r = get_object_or_404(models.Requisition, pk=pk)
    engine.unlock_requisition(r)
    return Response(engine.requisition_form(r))


@api_view(['GET'])
def requisition_source_lots(request, pk):
    """Лоты проекта требования, лежащие на Центральном, — пикер строки."""
    r = get_object_or_404(models.Requisition, pk=pk)
    return Response(engine.requisition_source_lots(r))


# --------------------------------------------------------------------------- #
#  Закрытие проекта (волна 6): списание / перевод + панель + мягкий замок
# --------------------------------------------------------------------------- #
@api_view(['GET'])
def available_lots(request):
    """Лоты всех проектов с остатком > 0 — сквозной пикер источника перевода."""
    return Response(engine.all_available_lots())


# ── Списание / Writeoff ──
def _writeoff_row(w):
    return {
        'id': w.id, 'has_files': w.has_files, 'code': w.code, 'number': w.number, 'date': w.date,
        'project_code': w.project.code, 'reason': w.reason,
        'locked': w.locked, 'lines': w.lines.count(),
    }


@api_view(['GET', 'POST'])
def writeoffs(request):
    """Список списаний (дерево) / рождение нового акта по клику (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            w = engine.create_writeoff(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None, reason=d.get('reason') or '')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.writeoff_form(w), status=http.HTTP_201_CREATED)

    rows = [_writeoff_row(w) for w in models.Writeoff.objects
            .select_related('project')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def writeoff_detail(request, pk):
    """Форма списания: строки-лоты (`−ISSUE`) + живой остаток источника + итог.
    PATCH — правка шапки (№ акта / дата / причина) прямо в форме. DELETE — удаление."""
    w = get_object_or_404(models.Writeoff, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(w)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_writeoff(
                w, number=d['number'] if 'number' in d else None,
                date=d['date'] if 'date' in d else None,
                reason=d['reason'] if 'reason' in d else None, user=_resolve_author(d),
                project=_resolve_project(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.writeoff_form(w))


@api_view(['POST'])
def writeoff_lines(request, pk):
    """Добавить строку списания — выбытие партии из проекта (`−ISSUE`)."""
    w = get_object_or_404(models.Writeoff, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.add_writeoff_line(w, lot, _dec(d.get('qty')),
                                 location=_optional_location(d))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.writeoff_form(w), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def writeoff_line_detail(request, pk):
    """Автосейв количества строки списания (PATCH) / удаление строки (DELETE)."""
    line = get_object_or_404(
        models.StockLine.objects.select_related('document', 'lot'),
        pk=pk, document__kind=models.StockDocument.Kind.WRITEOFF)
    writeoff = line.document
    try:
        if request.method == 'DELETE':
            engine.remove_writeoff_line(line)
        else:
            engine.update_writeoff_line(line, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.writeoff_form(writeoff))


@api_view(['POST'])
def writeoff_lock(request, pk):
    """Провести списание — форма read-only (единый мягкий замок)."""
    w = get_object_or_404(models.Writeoff, pk=pk)
    try:
        engine.lock_writeoff(w)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.writeoff_form(w))


@api_view(['POST'])
def writeoff_unlock(request, pk):
    """Снять замок списания — снова разрешить правку."""
    w = get_object_or_404(models.Writeoff, pk=pk)
    engine.unlock_writeoff(w)
    return Response(engine.writeoff_form(w))


# ── Перевод / Reassignment ──
def _reassignment_row(r):
    return {
        'id': r.id, 'has_files': r.has_files, 'code': r.code, 'number': r.number, 'date': r.date,
        'project_code': r.project.code, 'locked': r.locked,
        'lines': r.lines.count(),
    }


@api_view(['GET', 'POST'])
def reassignments(request):
    """Список переводов (дерево) / рождение нового по клику (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            r = engine.create_reassignment(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.reassignment_form(r), status=http.HTTP_201_CREATED)

    rows = [_reassignment_row(r) for r in models.Reassignment.objects
            .select_related('project')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def reassignment_detail(request, pk):
    """Форма перевода: строки (источник → потомок) + живой остаток источника.
    PATCH — правка шапки (№ / дата) прямо в форме. DELETE — удаление."""
    r = get_object_or_404(models.Reassignment, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(r)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_reassignment(
                r, number=d['number'] if 'number' in d else None,
                date=d['date'] if 'date' in d else None, user=_resolve_author(d),
                project=_resolve_project(d), **_code_kw(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.reassignment_form(r))


@api_view(['POST'])
def reassignment_lines(request, pk):
    """Добавить строку перевода — отпочкование (`−ISSUE` источника + `+RECEIPT`)."""
    r = get_object_or_404(models.Reassignment, pk=pk)
    d = request.data
    try:
        source = models.Lot.objects.get(pk=d['source_lot_id'])
        engine.add_reassignment_line(r, source, _dec(d.get('qty')),
                                     location=_optional_location(d))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны source_lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.reassignment_form(r), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def reassignment_line_detail(request, pk):
    """Автосейв количества строки перевода (PATCH) / удаление строки (DELETE)."""
    line = get_object_or_404(
        models.StockLine.objects.select_related('document', 'lot'),
        pk=pk, document__kind=models.StockDocument.Kind.REASSIGNMENT)
    reassignment = line.document
    try:
        if request.method == 'DELETE':
            engine.remove_reassignment_line(line)
        else:
            engine.update_reassignment_line(line, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.reassignment_form(reassignment))


@api_view(['POST'])
def reassignment_lock(request, pk):
    """Провести перевод — форма read-only (единый мягкий замок)."""
    r = get_object_or_404(models.Reassignment, pk=pk)
    try:
        engine.lock_reassignment(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.reassignment_form(r))


@api_view(['POST'])
def reassignment_unlock(request, pk):
    """Снять замок перевода — снова разрешить правку."""
    r = get_object_or_404(models.Reassignment, pk=pk)
    try:
        engine.unlock_reassignment(r)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.reassignment_form(r))


# ── Инвентаризация / Inventory (записываемое ядро, волна 9) ──
def _inventory_row(i):
    return {
        'id': i.id, 'has_files': i.has_files, 'code': i.code, 'description': i.description,
        'number': i.number, 'date': i.date,
        'project_code': i.project.code,
        'locked': i.locked, 'lines': i.lots.count(),
    }


@api_view(['GET', 'POST'])
def inventories(request):
    """Список инвентаризаций (дерево) / рождение нового акта по клику (Ф12e)."""
    if request.method == 'POST':
        d = request.data
        try:
            i = engine.create_inventory(
                _anchor_project(d), _actor(request), d.get('number') or '',
                date=d.get('date') or None)
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.inventory_form(i), status=http.HTTP_201_CREATED)

    rows = [_inventory_row(i) for i in models.Inventory.objects
            .select_related('project')
            .annotate(has_files=_ORDER_HAS_FILES).order_by('-id')]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def inventory_detail(request, pk):
    """Форма инвентаризации: строки-лоты (`+RECEIPT`) + провенанс + итог.
    PATCH — правка шапки (№ акта / дата / примечание) прямо в форме. DELETE — удаление."""
    i = get_object_or_404(models.Inventory, pk=pk)
    if request.method == 'DELETE':
        return _delete_order(i)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_inventory(
                i, number=d['number'] if 'number' in d else None,
                date=d['date'] if 'date' in d else None,
                code=d['code'] if 'code' in d else engine._UNSET,
                description=d['description'] if 'description' in d else None,
                user=_resolve_author(d),
                project=_resolve_project(d), location=_resolve_location(d))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.inventory_form(i))


@api_view(['POST'])
def inventory_lots(request, pk):
    """Добавить строку акта — рождается «найденная» партия (`+RECEIPT`).

    `predecessor_id` (опц.) — списанный лот-источник (ре-материализация серого
    остатка): item/цена/название/зав.№ наследуются, если не заданы явно.
    """
    i = get_object_or_404(models.Inventory, pk=pk)
    d = request.data
    try:
        pred = None
        if d.get('predecessor_id'):
            pred = models.Lot.objects.select_related('item').get(pk=d['predecessor_id'])
        # Волна 26: стоимость не задана → движок даёт потомку списанного долю стоимости
        # предшественника (без предшественника — ноль).
        cost = _dec(d.get('cost'))
        if pred is not None:
            item = pred.item
            lot_description = d['lot_description'] if 'lot_description' in d else pred.description
            lot_code = d['lot_code'] if 'lot_code' in d else pred.code
        else:
            item = models.Item.objects.get(pk=d['item_id'])
            lot_description = d.get('lot_description') or ''
            lot_code = d.get('lot_code') or ''
        engine.add_inventory_lot(
            i, item, _dec(d.get('qty')), cost=cost,
            lot_description=lot_description, lot_code=lot_code,
            predecessor=pred)
    except (KeyError, models.Item.DoesNotExist, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны item_id (или predecessor_id), qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.inventory_form(i), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def inventory_lot_detail(request, pk):
    """Автосейв строки акта (PATCH) / удаление строки (DELETE)."""
    lot = get_object_or_404(
        models.Lot.objects.select_related('origin', 'item'), pk=pk)
    if lot.origin.kind != models.StockDocument.Kind.INVENTORY:
        return _bad('Партия не из инвентаризации — правка через её origin-документ.')
    inventory = lot.origin
    try:
        if request.method == 'DELETE':
            engine.remove_inventory_lot(lot)
        else:
            d = request.data
            engine.update_inventory_lot(
                lot,
                qty=_dec(d['qty']) if 'qty' in d else None,
                cost=_dec(d['cost']) if 'cost' in d else None,
                lot_description=d['lot_description'] if 'lot_description' in d else None,
                lot_code=d['lot_code'] if 'lot_code' in d else None)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.inventory_form(inventory))


@api_view(['POST'])
def inventory_lock(request, pk):
    """Провести инвентаризацию — форма read-only (единый мягкий замок)."""
    i = get_object_or_404(models.Inventory, pk=pk)
    try:
        engine.lock_inventory(i)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.inventory_form(i))


@api_view(['POST'])
def inventory_unlock(request, pk):
    """Снять замок инвентаризации — снова разрешить правку."""
    i = get_object_or_404(models.Inventory, pk=pk)
    try:
        engine.unlock_inventory(i)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.inventory_form(i))


@api_view(['GET'])
def written_off_lots(request):
    """Списанные лоты — пикер ре-материализации (серый остаток → на баланс)."""
    return Response(engine.written_off_lots())


# ── Панель закрытия проекта + мосты + мягкий замок ──
@api_view(['GET'])
def project_closure(request, pk):
    """Панель закрытия проекта: остаточные лоты (live≠0) + готовность к закрытию."""
    project = get_object_or_404(models.Project, pk=pk)
    return Response(engine.project_closure(project))


@api_view(['POST'])
def project_writeoff_lot(request, pk):
    """Мост «списать остаток»: свести лот проекта в 0 актом списания (`−ISSUE`)."""
    project = get_object_or_404(models.Project, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.writeoff_lot(project, lot, _dec(d.get('qty')), _actor(request))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_closure(project))


@api_view(['POST'])
def project_stock_lot(request, pk):
    """Мост «на баланс»: отпочковать остаток проекта в белый «Собственный склад»."""
    project = get_object_or_404(models.Project, pk=pk)
    d = request.data
    try:
        lot = models.Lot.objects.get(pk=d['lot_id'])
        engine.reassignment_lot(project, lot, _dec(d.get('qty')), _actor(request))
    except (KeyError, models.Lot.DoesNotExist) as e:
        return _bad(f'Нужны lot_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_closure(project))


@api_view(['POST'])
def project_lock(request, pk):
    """Закрыть проект (`active → closed`) — мягкий замок-веха (gate: остатков нет)."""
    project = get_object_or_404(models.Project, pk=pk)
    try:
        engine.lock_project(project)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_closure(project))


@api_view(['POST'])
def project_unlock(request, pk):
    """Переоткрыть закрытый проект (`closed → active`)."""
    project = get_object_or_404(models.Project, pk=pk)
    try:
        engine.unlock_project(project)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.project_closure(project))


# --------------------------------------------------------------------------- #
#  Планирование закупок (волна 7): записываемый Procurement + витрина по охвату
# --------------------------------------------------------------------------- #
# Волна 19, Ф13: экрана «Командный свод» больше нет — его маршруты (`/command-deficit/`
# и мост `add-to-procurement/`) сняты. Свод стал табом «К закупке» конкретной закупки
# (`/procurements/<pk>/deficit/`), а мост кладёт позицию **в эту** закупку, без магии
# «найти-или-создать последний черновик».
def _procurement_row(p, closed):
    """Строка списка закупок-планов для дерева навигации (`closed` —
    `engine.procurements_closed`: план целиком взят зафиксированными заказами)."""
    return {
        'id': p.id, 'code': p.code, 'description': p.description,
        'project_code': p.project.code,                  # волна 24: закупка проектная
        'locked': p.locked, 'closed': closed[p.id],
        'date': p.date, 'lines': p.lines.count(),
    }


@api_view(['GET', 'POST'])
def procurements(request):
    """Список закупок-планов (дерево) / создание новой (призрачная строка)."""
    if request.method == 'POST':
        d = request.data
        try:
            p = engine.create_procurement(
                _anchor_project(d), _actor(request),
                date=d.get('date') or None,
                code=(d.get('code') or '').strip() or None,
                description=(d.get('description') or '').strip())
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.procurement_form(p), status=http.HTTP_201_CREATED)

    # Ф17: ВСЕ закупки — прятать нечего (закупок-пустышек больше не бывает, см. engine)
    procs = list(models.Procurement.objects.select_related('project').order_by('-id'))
    closed = engine.procurements_closed(procs)
    rows = [_procurement_row(p, closed) for p in procs]
    return Response(rows)


@api_view(['GET', 'PATCH', 'DELETE'])
def procurement_detail(request, pk):
    """Форма закупки-плана: охват (вычисляемый) + строки (item, qty) + итог.
    PATCH — правка шапки (дата / код / описание / проект).
    DELETE — удаление закупки (WAVE14 Ф2) под замком; friendly-guard (заказы/отправка)."""
    p = get_object_or_404(models.Procurement, pk=pk)
    if request.method == 'DELETE':
        return _friendly_delete(engine.delete_procurement, p)
    if request.method == 'PATCH':
        d = request.data
        try:
            engine.update_procurement(
                p, date=d['date'] if 'date' in d else None,
                code=d['code'] if 'code' in d else engine._UNSET,
                description=d['description'] if 'description' in d else None,
                user=_resolve_author(d),
                project=_resolve_project(d), project_order_ids=d.get('project_order_ids'))
        except models.Project.DoesNotExist:
            return _bad('Проект не найден.')
        except User.DoesNotExist:
            return _bad('Пользователь не найден.')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
    return Response(engine.procurement_form(p))


@api_view(['POST'])
def procurement_lines(request, pk):
    """Добавить строку закупки-плана (только в черновике)."""
    p = get_object_or_404(models.Procurement, pk=pk)
    d = request.data
    try:
        item = models.Item.objects.get(pk=d['item_id'])
        engine.add_procurement_line(p, item, _dec(d.get('qty')))
    except (KeyError, models.Item.DoesNotExist) as e:
        return _bad(f'Нужны item_id, qty ({e}).')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.procurement_form(p), status=http.HTTP_201_CREATED)


@api_view(['PATCH', 'DELETE'])
def procurement_line_detail(request, pk):
    """Автосейв количества строки закупки-плана (PATCH) / удаление (DELETE)."""
    line = get_object_or_404(
        models.ProcurementLine.objects.select_related('procurement'), pk=pk)
    procurement = line.procurement
    try:
        if request.method == 'DELETE':
            engine.remove_procurement_line(line)
        else:
            engine.update_procurement_line(line, _dec(request.data.get('qty')))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.procurement_form(procurement))


@api_view(['GET'])
def procurement_demand(request, pk):
    """Витрина «Потребность» закупки: свод покупных листьев по её охвату + `in_lines`."""
    p = get_object_or_404(models.Procurement, pk=pk)
    return Response(engine.procurement_demand(p))


def _procurement_transition(request, pk, fn):
    """Общий обработчик перехода замка закупки-плана (post/unpost)."""
    p = get_object_or_404(models.Procurement, pk=pk)
    try:
        fn(p)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.procurement_form(p))


@api_view(['POST'])
def procurement_lock(request, pk):
    """Утвердить закупку-план (draft → posted) — мягкий замок, строки read-only."""
    return _procurement_transition(request, pk, engine.lock_procurement)


@api_view(['POST'])
def procurement_unlock(request, pk):
    """Вернуть закупку-план в черновик (posted → draft)."""
    return _procurement_transition(request, pk, engine.unlock_procurement)


@api_view(['GET'])
def procurement_xlsx(request, pk):
    """Выгрузка xlsx-бланка закупки-плана — файл поставщику (attachment).

    **Имя файла = `code` закупки + дата скачивания** (`_xlsx_response`): человек
    скачивает «Нева-1 от 2026-08-10.xlsx», а не безликий `order-12.xlsx`.
    """
    p = get_object_or_404(models.Procurement, pk=pk)
    return _xlsx_response(engine.procurement_xlsx(p), p.code, f'закупка-{p.id}')


@api_view(['GET'])
def purchase_xlsx(request, pk):
    """Выгрузка xlsx-бланка заказа, включая черновики."""
    p = get_object_or_404(models.Purchase, pk=pk)
    return _xlsx_response(engine.purchase_xlsx(p), p.code, f'заказ-{p.id}')


# --------------------------------------------------------------------------- #
#  Привязка (волна 8, переделана 2026-08-05): раскладка плана по ЗАКАЗАМ закупки
# --------------------------------------------------------------------------- #
@api_view(['GET'])
def procurement_allocation(request, pk):
    """Проекция «Привязка»: строка плана × заказы закупки + веер заказов."""
    p = get_object_or_404(models.Procurement, pk=pk)
    return Response(engine.procurement_allocation(p))


@api_view(['POST'])
def procurement_purchases(request, pk):
    """«Новый заказ» из закупки (волна 24): черновой заказ из выбранных позиций плана,
    количество — остаток. `item_ids` пуст — заказ набирают руками в его форме."""
    p = get_object_or_404(models.Procurement, pk=pk)
    d = request.data
    try:
        item_ids = [int(i) for i in (d.get('item_ids') or [])]
        pu = engine.create_purchase(p, _actor(request), item_ids=item_ids)
    except (TypeError, ValueError):
        return _bad('item_ids — список id изделий.')
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(engine.purchase_form(pu), status=http.HTTP_201_CREATED)


# --------------------------------------------------------------------------- #
#  Вложения (волна 11): PDF/сканы к документам и изделиям (exclusive-arc владелец)
# --------------------------------------------------------------------------- #
@api_view(['GET', 'POST'])
def attachments(request, owner_type, owner_id):
    """Список вложений владельца (GET) / загрузка файла (POST, multipart).

    owner_type — имя FK-владельца (`receipt`/`transfer`/`item`/…); файл в поле
    `file`, описание — в `description`. Автор берётся из документа (`_actor`).
    """
    if request.method == 'POST':
        try:
            owner = engine.resolve_attachment_owner(owner_type, owner_id)
            att = engine.add_attachment(
                owner_type, owner, request.FILES.get('file'),
                _actor(request), description=request.data.get('description') or '')
        except ValidationError as e:
            return _bad(e.messages[0] if e.messages else e)
        return Response(engine.attachment_row(att), status=http.HTTP_201_CREATED)
    try:
        rows = engine.attachments_for(owner_type, owner_id)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(rows)


@api_view(['PATCH', 'DELETE'])
def attachment_detail(request, pk):
    """Правка описания (PATCH `description`) / удаление вложения (DELETE — файл с диска)."""
    att = get_object_or_404(models.Attachment, pk=pk)
    if request.method == 'DELETE':
        engine.delete_attachment(att)
        return Response(status=http.HTTP_204_NO_CONTENT)
    d = request.data
    engine.update_attachment(att, description=d.get('description'))
    return Response(engine.attachment_row(att))


# Inline-безопасные типы: браузер их не выполнит как код. Всё прочее (html/svg с
# JS, zip, STEP, xlsx, …) отдаём как загрузку — иначе html/svg исполнился бы в
# нашем origin (хранимый XSS: доступ к сессии/CSRF, вызовы API от лица юзера).
# Вместе с nosniff это надёжно и против подделки content_type: даже если клиент
# соврёт «image/png» для html-файла, браузер не сниффит и как HTML не отрендерит.
_INLINE_CONTENT_TYPES = frozenset({
    'application/pdf',
    'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp',
})


# --------------------------------------------------------------------------- #
#  Синхронизация справочника с библиотекой компонентов (волна 15)
# --------------------------------------------------------------------------- #
def _library_files(request):
    """Мульти-файл загрузка библиотеки → список `(filename, bytes)` для движка.
    Файлы в поле `files` (несколько); `.read()` тянет содержимое UploadedFile."""
    return [(f.name, f.read()) for f in request.FILES.getlist('files')]


@api_view(['POST'])
def library_diff(request):
    """Загрузить CSV библиотеки → диф против справочника. Форма грузит таблицы,
    сервер декодит CP1251/парсит и возвращает строки со статусом
    (новый/изменился/пропал→сирота|совпадает) для показа с чекбоксами.

    Сверка ничего не пишет: изделия не трогаются до «Применить». (Волна 22 заводила
    здесь категории загруженных классов ради таба «Категории» — снято 2026-10-15:
    класс по имени файла упразднён, всё библиотечное — `engine.LIBRARY_CATEGORY`.)"""
    try:
        rows = engine.library_diff(engine.parse_library(_library_files(request)))
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response({'rows': rows})


@api_view(['POST'])
def library_apply(request):
    """Применить подтверждённые строки дифа. Форма шлёт те же файлы + `confirmed`
    (JSON-список `code` с отмеченными галочками). Диф пересчитывается на
    сервере (не доверяем значениям клиента), применяются только подтверждённые."""
    raw = request.data.get('confirmed') or '[]'
    try:
        confirmed = json.loads(raw) if isinstance(raw, str) else list(raw)
    except (ValueError, TypeError):
        return _bad('Некорректный список подтверждённых строк.')
    try:
        parsed = engine.parse_library(_library_files(request))
        summary = engine.apply_library_diff(parsed, confirmed)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    return Response(summary)


@api_view(['POST'])
def item_recalc_cost(request, pk):
    """Пересчитать оценочную стоимость производимого изделия роллапом по BOM
    (кнопка «Пересчитать стоимость»). Пишет оценку во все производимые узлы
    поддерева; возвращает экран изделия + сводку роллапа (`updated`/`incomplete`)."""
    item = get_object_or_404(models.Item, pk=pk)
    try:
        rollup = engine.rollup_estimated_cost(item)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    item.refresh_from_db()
    return Response({**_item_detail_payload(item), 'rollup': rollup})


@api_view(['POST'])
def item_adopt_price(request, pk):
    """«Взять в оценку» (волна 26): оценка покупного ← последняя цена по счёту."""
    item = get_object_or_404(models.Item, pk=pk)
    try:
        engine.adopt_last_price(item)
    except ValidationError as e:
        return _bad(e.messages[0] if e.messages else e)
    item.refresh_from_db()
    return Response(_item_detail_payload(item))


@api_view(['GET'])
def attachment_download(request, pk):
    """Отдать файл вложения (стрим через WSGI; публичного /media/ нет).

    Безопасные типы (PDF/картинки) — inline (смотреть во вкладке), остальное —
    принудительная загрузка + `nosniff`. Место под проверку логина/прав — здесь.
    """
    att = get_object_or_404(models.Attachment, pk=pk)
    inline = att.content_type in _INLINE_CONTENT_TYPES
    resp = FileResponse(att.file.open('rb'), as_attachment=not inline,
                        filename=att.filename or f'attachment-{att.id}')
    if att.content_type:
        resp['Content-Type'] = att.content_type
    resp['X-Content-Type-Options'] = 'nosniff'
    return resp

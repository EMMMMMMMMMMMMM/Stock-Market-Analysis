import math


def fresh(owner, execution_id, awake_now, boot, wall_now):
    if owner.get('executionId') != execution_id:
        return False
    if 'awakeMs' in owner:
        if owner.get('boot') != boot:
            return False
        value = owner.get('awakeMs')
        now = awake_now
    else:
        # 旧运行缺少运行时钟时保留旧检测；新协议不能静默丢弃启动身份。
        value = owner.get('at')
        now = wall_now
    if not isinstance(value, (int, float)) or not math.isfinite(value):
        return False
    return 0 <= now - value <= 1500

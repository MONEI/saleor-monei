from datetime import timedelta

from saleor.settings import *  # noqa: F403

# An idle custom schedule at the head of Celery's heap can stall the other
# schedules. Run Saleor's checkout sweep on a fixed cadence in the e2e stack.
CELERY_BEAT_SCHEDULE = {
    "checkout-automatic-completion": {
        **CELERY_BEAT_SCHEDULE["checkout-automatic-completion"],
        "schedule": timedelta(minutes=1),
    }
}
